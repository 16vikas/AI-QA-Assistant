import { once } from "node:events";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createAppServices } from "./services.js";
import { CredentialVault } from "./security/credential-vault.js";
import { QaStore } from "./storage/sqlite-store.js";

const key = Buffer.alloc(32, 19).toString("base64");

describe("provider and Azure configuration APIs", () => {
  let server: Server;
  let baseUrl: string;
  let services: ReturnType<typeof createAppServices>;
  let nativeFetch: typeof fetch;
  let externalFetch: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.stubEnv("QA_CREDENTIAL_ENCRYPTION_KEY", key);
    services = createAppServices(new QaStore(":memory:"));
    server = createApp(services).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server failed to start.");
    baseUrl = `http://127.0.0.1:${address.port}/api`;
    nativeFetch = globalThis.fetch;
    externalFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      return url.hostname === "127.0.0.1" ? nativeFetch(input, init) : externalFetch(input, init);
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    services.store.close();
  });

  it("persists provider credentials encrypted and masks them in API responses", async () => {
    const save = await fetch(`${baseUrl}/ai/providers/openai`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        apiKey: "never-return-this-key",
        cloudDataAuthorized: true,
      }),
    });
    expect(save.status).toBe(200);
    const savedProfile = await save.json();
    expect(savedProfile).toMatchObject({ provider: "openai", hasApiKey: true });
    expect(JSON.stringify(savedProfile)).not.toContain("never-return-this-key");
    const ciphertext = services.store.getSecret("ai:openai");
    expect(ciphertext).not.toContain("never-return-this-key");
    expect(new CredentialVault(() => key).decrypt(ciphertext!)).toBe("never-return-this-key");

    const listing = await fetch(`${baseUrl}/ai/providers`).then((response) => response.json());
    expect(JSON.stringify(listing)).not.toContain("never-return-this-key");
    expect(listing.providers.find((profile: { id: string }) => profile.id === "openai").hasApiKey).toBe(true);

    const disconnected = await fetch(`${baseUrl}/ai/providers/openai`, { method: "DELETE" }).then((response) => response.json());
    expect(disconnected.defaultProviderId).toBe("ollama");
    expect(disconnected.providers.some((profile: { id: string }) => profile.id === "openai")).toBe(false);
    expect(services.store.getSecret("ai:openai")).toBeNull();
  });

  it("tests a model through a mocked model-list API without returning the API key", async () => {
    externalFetch.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: "test-model" }] })));
    const response = await fetch(`${baseUrl}/ai/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-only-secret",
        cloudDataAuthorized: true,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connectionState: "connected", selectedModelAvailable: true });
    const [url, request] = externalFetch.mock.calls[0];
    expect(String(url)).toBe("https://api.example.test/v1/models");
    expect(request.method ?? "GET").toBe("GET");
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer test-only-secret");
    const encryptedKey = services.store.getSecret("ai:openai");
    expect(encryptedKey).not.toContain("test-only-secret");
    expect(new CredentialVault(() => key).decrypt(encryptedKey!)).toBe("test-only-secret");
  });

  it("returns a masked JSON error when OpenAI rejects an invalid API key", async () => {
    externalFetch.mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Incorrect API key: do-not-return-this-key", type: "authentication_error" },
    }), { status: 401 }));
    const response = await fetch(`${baseUrl}/ai/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-4o-mini",
        baseUrl: "https://api.example.test/v1",
        apiKey: "do-not-return-this-key",
        cloudDataAuthorized: true,
      }),
    });

    expect(response.status).toBe(401);
    const result = await response.json();
    expect(result).toMatchObject({
      error: "Incorrect API key: [redacted]",
      code: "invalid_credentials",
      upstreamStatus: 401,
    });
    expect(JSON.stringify(result)).not.toContain("do-not-return-this-key");
  });

  it("preserves safe OpenAI server-error status and diagnostic in the HTTP response", async () => {
    externalFetch.mockResolvedValue(new Response(JSON.stringify({
      error: { message: "The service is temporarily unavailable.", type: "server_error" },
    }), { status: 503 }));
    const response = await fetch(`${baseUrl}/ai/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-only-secret",
        cloudDataAuthorized: true,
      }),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: "The service is temporarily unavailable.",
      code: "temporary_server_error",
      upstreamStatus: 503,
      retryable: false,
    });
  });

  it("returns structured network diagnostics without logging credentials or host details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cause = Object.assign(new Error("connect ECONNREFUSED provider.example:443"), {
      code: "ECONNREFUSED",
    });
    externalFetch.mockRejectedValue(new TypeError("fetch failed", { cause }));
    const response = await fetch(`${baseUrl}/ai/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "test-model",
        baseUrl: "https://provider.example/v1",
        apiKey: "test-only-secret",
        cloudDataAuthorized: true,
      }),
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      error: "The OpenAI endpoint refused the connection. Check the configured base URL and network access.",
      code: "connection_refused",
      provider: "openai",
      diagnosticCode: "ECONNREFUSED",
    });
    expect(JSON.stringify(body)).not.toContain("test-only-secret");
    expect(JSON.stringify(log.mock.calls)).not.toContain("test-only-secret");
    expect(JSON.stringify(log.mock.calls)).not.toContain("provider.example");
  });

  it.each([
    ["ENOTFOUND", 502, "dns_error"],
    ["ETIMEDOUT", 504, "timeout"],
  ] as const)("maps %s provider transport failures to HTTP %i", async (causeCode, expectedStatus, expectedCode) => {
    const cause = Object.assign(new Error(`provider request failed: ${causeCode}`), { code: causeCode });
    externalFetch.mockRejectedValue(new TypeError("fetch failed", { cause }));
    const response = await fetch(`${baseUrl}/ai/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "test-model",
        baseUrl: "https://provider.example/v1",
        apiKey: "test-only-secret",
        cloudDataAuthorized: true,
      }),
    });

    expect(response.status).toBe(expectedStatus);
    expect(await response.json()).toMatchObject({
      code: expectedCode,
      diagnosticCode: causeCode,
      provider: "openai",
    });
  });

  it("returns structured OpenAI transport failures from the story-analysis workflow", async () => {
    await fetch(`${baseUrl}/stories`);
    const secret = "analysis-test-secret";
    services.store.saveAiProviderProfile({
      id: "openai",
      provider: "openai",
      model: "gpt-4.1-mini",
      baseUrl: "https://api.openai.com/v1",
      isDefault: true,
      connectionState: "connected",
      cloudDataAuthorized: true,
      lastTestedAt: new Date().toISOString(),
    }, new CredentialVault(() => key).encrypt(secret));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cause = Object.assign(new Error("connect ECONNREFUSED api.openai.com:443"), {
      code: "ECONNREFUSED",
    });
    externalFetch.mockRejectedValue(new TypeError("fetch failed", { cause }));

    const response = await fetch(`${baseUrl}/stories/MOCK-101/analysis`, { method: "POST" });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      error: "The OpenAI endpoint refused the connection. Check the configured base URL and network access.",
      code: "connection_refused",
      provider: "openai",
      diagnosticCode: "ECONNREFUSED",
    });
    expect(services.store.listReviews("MOCK-101")).toHaveLength(0);
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(log.mock.calls)).not.toContain("api.openai.com");
  });

  it("switches analysis, scenario, and test-case workflows to the saved OpenAI provider", async () => {
    let chatRequestCount = 0;
    externalFetch.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "test-model" }] }));
      }
      chatRequestCount += 1;
      const result = chatRequestCount === 1
        ? {
          summary: "Analysis returned by the configured provider.",
          gaps: [],
          businessRules: [],
          dependencies: [],
          validations: [],
          missingRequirements: [],
          ambiguities: [],
          questions: [],
          risks: [],
          recommendations: [],
        }
        : chatRequestCount === 2
          ? {
            scenarios: [{
              title: "OpenAI scenario",
              description: "Generated by OpenAI.",
              category: "positive",
              requirementReference: null,
              priority: null,
              expectedOutcome: "The workflow completes.",
              requiresClarification: false,
            }],
          }
          : {
            testCases: [{
              scenarioIndex: 0,
              title: "OpenAI test case",
              preconditions: [],
              testData: [],
              steps: ["Run the OpenAI scenario."],
              expectedResult: "The workflow completes.",
              category: "positive",
              priority: null,
              requirementReference: null,
            }],
          };
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify(result),
          },
        }],
      }));
    });
    const body = {
      provider: "openai",
      model: "test-model",
      baseUrl: "https://api.example.test/v1",
      apiKey: "test-only-secret",
      cloudDataAuthorized: true,
    };
    await fetch(`${baseUrl}/ai/providers/openai`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await fetch(`${baseUrl}/ai/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const activate = await fetch(`${baseUrl}/ai/providers/openai/default`, { method: "POST" });
    expect(activate.status).toBe(200);

    const analysis = await fetch(`${baseUrl}/stories/MOCK-101/analysis`, { method: "POST" });
    expect(analysis.status).toBe(200);
    expect((await analysis.json()).review.analysis.summary).toBe("Analysis returned by the configured provider.");

    const scenarios = await fetch(`${baseUrl}/stories/MOCK-101/scenarios`, { method: "POST" });
    expect(scenarios.status).toBe(200);
    const scenarioRecord = await scenarios.json();
    expect(scenarioRecord.review.scenarios[0].title).toBe("OpenAI scenario");
    const approval = await fetch(`${baseUrl}/reviews/${scenarioRecord.id}/scenarios/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approved" }),
    });
    expect(approval.status).toBe(200);

    const testCases = await fetch(`${baseUrl}/stories/MOCK-101/test-cases`, { method: "POST" });
    expect(testCases.status).toBe(200);
    expect((await testCases.json()).review.testCases[0].title).toBe("OpenAI test case");

    const chatCalls = externalFetch.mock.calls.filter(([input]) => String(input).endsWith("/chat/completions"));
    expect(chatCalls).toHaveLength(3);
    for (const [input, init] of chatCalls) {
      expect(String(input)).toBe("https://api.example.test/v1/chat/completions");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-only-secret");
      expect(JSON.parse(String(init.body)).model).toBe("test-model");
    }
  });

  it("rejects cloud provider activation until authorization and credentials are configured", async () => {
    const save = await fetch(`${baseUrl}/ai/providers/openai`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        apiKey: "secret",
        cloudDataAuthorized: false,
      }),
    });
    expect(save.status).toBe(200);
    const activate = await fetch(`${baseUrl}/ai/providers/openai/default`, { method: "POST" });
    expect(activate.status).toBe(409);
    expect((await activate.json()).error).toContain("authorization");
  });

  it("stores no PAT in the response and enables only successfully probed Azure permissions", async () => {
    externalFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/_apis/projects/")) return new Response(JSON.stringify({ id: "project-id" }));
      if (url.includes("/wit/wiql")) return new Response(JSON.stringify({ workItems: [] }));
      if (url.includes("/wit/workitems/$Bug")) return new Response("{}", { status: 403 });
      if (url.includes("/test/plans")) return new Response("{}", { status: 403 });
      return new Response("{}", { status: 404 });
    });
    const response = await fetch(`${baseUrl}/azure-devops/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationUrl: "https://dev.azure.com/example-org",
        project: "Example Project",
        qaUserIdentity: "qa@example.test",
        pat: "azure-pat-secret",
      }),
    });
    expect(response.status).toBe(200);
    const status = await response.json();
    expect(status).toMatchObject({
      connectionState: "Connected",
      source: "AZURE_DEVOPS",
      hasPat: true,
      permissions: {
        readStories: true,
        fetchLinkedBugs: true,
        createBugs: false,
        linkBugs: false,
        testPlans: false,
      },
    });
    expect(JSON.stringify(status)).not.toContain("azure-pat-secret");
    expect(services.store.getSecret("azure-devops:pat")).not.toContain("azure-pat-secret");

    const disconnected = await fetch(`${baseUrl}/azure-devops/disconnect`, { method: "POST" }).then((result) => result.json());
    expect(disconnected.connectionState).toBe("Not Connected");
    expect(disconnected.hasPat).toBe(false);
    expect(services.store.getSecret("azure-devops:pat")).toBeNull();

    const reconnected = await fetch(`${baseUrl}/azure-devops/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationUrl: "https://dev.azure.com/example-org",
        project: "Example Project",
        qaUserIdentity: "qa@example.test",
        pat: "azure-pat-secret",
      }),
    }).then((result) => result.json());
    expect(reconnected.connectionState).toBe("Connected");
    expect(reconnected.hasPat).toBe(true);
  });

  it("does not persist Azure credentials when authentication fails", async () => {
    externalFetch.mockResolvedValue(new Response("{}", { status: 401 }));
    const response = await fetch(`${baseUrl}/azure-devops/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationUrl: "https://dev.azure.com/example-org",
        project: "Example Project",
        qaUserIdentity: "qa@example.test",
        pat: "invalid-pat",
      }),
    });
    expect(response.status).toBe(401);
    expect(services.store.getSecret("azure-devops:pat")).toBeNull();
  });

  it("uses only validated Azure permissions for story reads, Bug linking, Bug creation, and Test Plans", async () => {
    externalFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/_apis/projects/")) return new Response(JSON.stringify({ id: "project-id" }));
      if (url.includes("/wit/wiql")) return new Response(JSON.stringify({ workItems: [{ id: 123 }] }));
      if (url.includes("/wit/workitems/123?")) return new Response(JSON.stringify({
        id: 123,
        relations: [{ rel: "System.LinkTypes.Related", url: "https://dev.azure.com/org/project/_apis/wit/workItems/456" }],
      }));
      if (url.includes("/wit/workitems?ids=123")) return new Response(JSON.stringify({
        value: [{
          id: 123,
          url: "https://dev.azure.com/org/project/_apis/wit/workItems/123",
          fields: {
            "System.Title": "Live story",
            "System.Description": "Description from Azure.",
            "Microsoft.VSTS.Common.AcceptanceCriteria": "One criterion",
            "System.State": "Active",
          },
        }],
      }));
      if (url.includes("/wit/workitems?ids=456")) return new Response(JSON.stringify({
        value: [{ id: 456, fields: { "System.WorkItemType": "Bug", "System.Title": "Related bug" } }],
      }));
      if (url.includes("/wit/workitems/$Bug")) return new Response(JSON.stringify({ id: 999 }));
      if (url.includes("/test/plans")) return new Response(JSON.stringify({ value: [{ id: 7 }] }));
      return new Response("{}", { status: 404 });
    });

    const connection = await fetch(`${baseUrl}/azure-devops/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationUrl: "https://dev.azure.com/example-org",
        project: "Example Project",
        qaUserIdentity: "qa@example.test",
        pat: "azure-pat-secret",
      }),
    });
    expect((await connection.json()).permissions).toMatchObject({
      readStories: true,
      createBugs: true,
      linkBugs: true,
      testPlans: true,
    });

    const storiesResponse = await fetch(`${baseUrl}/stories`).then((result) => result.json());
    expect(storiesResponse.items[0]).toMatchObject({ id: "123", source: "azure-devops", title: "Live story" });
    const linkedBugs = await fetch(`${baseUrl}/azure-devops/stories/123/bugs`).then((result) => result.json());
    expect(linkedBugs.items[0].fields["System.Title"]).toBe("Related bug");
    const plans = await fetch(`${baseUrl}/azure-devops/test-plans`).then((result) => result.json());
    expect(plans.value[0].id).toBe(7);

    const now = new Date().toISOString();
    services.store.saveBugDraft({
      id: "approved-draft",
      storyId: "123",
      title: "QA bug",
      description: "Approved issue description.",
      preconditions: null,
      steps: [],
      expectedResult: null,
      actualResult: null,
      environment: null,
      severity: null,
      priority: null,
      missingInformation: [],
      followUpQuestions: [],
      duplicateCandidates: [],
      status: "approved",
      source: "ai-draft",
      createdAt: now,
      updatedAt: now,
    });
    const submitted = await fetch(`${baseUrl}/bugs/approved-draft/submit`, { method: "POST" });
    expect(submitted.status).toBe(201);
    expect(services.store.getBugDraft("approved-draft")?.status).toBe("submitted");
    const createCall = externalFetch.mock.calls.find(([input]) => String(input).includes("/wit/workitems/$Bug?api-version=7.1"));
    expect(JSON.parse(createCall?.[1].body as string)).toContainEqual(expect.objectContaining({
      path: "/relations/-",
    }));
  });
});
