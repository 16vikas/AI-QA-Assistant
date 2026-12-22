import { once } from "node:events";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createAppServices } from "./services.js";
import { QaStore } from "./storage/sqlite-store.js";

describe("workspace API", () => {
  const services = createAppServices(new QaStore(":memory:"));
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createApp(services).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("The test API server did not start on a TCP port.");
    }
    baseUrl = `http://127.0.0.1:${address.port}/api`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    services.store.close();
  });

  it("returns assigned sample stories clearly marked as mock data", async () => {
    const response = await fetch(`${baseUrl}/stories`);
    const body = await response.json();

    expect(body.source).toBe("MOCK");
    expect(body.connectionState).toBe("Not Connected");
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((story: { source: string }) => story.source === "mock")).toBe(true);
  });

  it("stores configuration but never marks Azure DevOps connected", async () => {
    const update = await fetch(`${baseUrl}/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        azureDevOps: {
          organizationUrl: "https://dev.azure.com/example",
          project: "Sample Project",
          qaUserIdentity: "qa@example.test",
        },
        user: { displayName: "Local QA", email: "qa@example.test" },
      }),
    });

    expect(update.status).toBe(200);
    const status = await fetch(`${baseUrl}/azure-devops/status`).then((res) => res.json());
    expect(status.connectionState).toBe("Not Connected");
    expect(status.writeOperationsEnabled).toBe(false);
    expect(status.source).toBe("MOCK");
  });

  it("prevents live Azure DevOps bug submission", async () => {
    const response = await fetch(`${baseUrl}/bugs/MOCK-BUG-DRAFT/submit`, {
      method: "POST",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("Not Connected"),
    });
    expect(services.store.listBugDrafts()).toHaveLength(0);
  });

  it("refreshes mock stories without creating duplicates", async () => {
    const first = await fetch(`${baseUrl}/stories/sync`, { method: "POST" }).then((res) =>
      res.json(),
    );
    const second = await fetch(`${baseUrl}/stories/sync`, { method: "POST" }).then((res) =>
      res.json(),
    );

    expect(first.source).toBe("mock");
    expect(first.items).toHaveLength(second.items.length);
    expect(second.items.every((story: { source: string }) => story.source === "mock")).toBe(true);
  });

  it("saves QA-edited requirement analysis without deleting dependent scenarios or test cases", async () => {
    const story = services.store.listStories()[0];
    if (!story) {
      throw new Error("The in-memory mock story was not seeded.");
    }
    const previous = services.store.saveReview({
      userStory: story,
      gaps: [],
      scenarios: [{
        id: "scenario-1",
        title: "Existing scenario",
        description: "An already approved scenario.",
        category: "positive",
        requiresClarification: false,
        approvalStatus: "approved",
      }],
      testCases: [{
        id: "case-1",
        scenarioId: "scenario-1",
        title: "Existing test",
        steps: ["Perform the action."],
        expectedResult: "The action completes.",
        category: "positive",
        status: "draft",
      }],
      status: "draft",
      analysis: {
        summary: "Previous analysis",
        gaps: [],
        businessRules: [],
        dependencies: [],
        validations: [],
        missingRequirements: [],
        ambiguities: [],
        questions: [],
        risks: [],
        recommendations: [],
      },
    });
    const editedAnalysis = {
      summary: "Edited analysis",
      gaps: [{
        id: "gap-1",
        title: "Expiry is unspecified",
        description: "The story does not define expiry.",
        severity: "medium",
        clarificationQuestion: "How long is the reset link valid?",
      }],
      businessRules: [],
      dependencies: [],
      validations: [],
      missingRequirements: [],
      ambiguities: [],
      questions: ["How long is the reset link valid?"],
      risks: [],
      recommendations: [],
    };

    const response = await fetch(`${baseUrl}/reviews/${previous.id}/analysis`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ analysis: editedAnalysis }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.review.analysis).toEqual(editedAnalysis);
    expect(body.review.gaps).toEqual(editedAnalysis.gaps);
    expect(body.review.scenarios).toHaveLength(1);
    expect(body.review.scenarios[0]).toMatchObject({
      id: "scenario-1",
      approvalStatus: "pending-review",
    });
    expect(body.review.testCases).toHaveLength(1);
    expect(body.review.testCasesStale).toBe(true);
    expect(body.review.analysisChangedSinceScenarios).toBe(true);
    expect(body.version).toBe(previous.version + 1);

    const invalidResponse = await fetch(`${baseUrl}/reviews/${body.id}/analysis`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ analysis: { summary: 7 } }),
    });
    expect(invalidResponse.status).toBe(400);
  });

  it("supports individual scenario decisions and keeps existing test cases traceable", async () => {
    const story = services.store.listStories()[0];
    if (!story) {
      throw new Error("The in-memory mock story was not seeded.");
    }
    const record = services.store.saveReview({
      userStory: story,
      gaps: [],
      scenarios: [
        {
          id: "scenario-one",
          title: "Scenario one",
          description: "First scenario.",
          category: "positive",
          requiresClarification: false,
          approvalStatus: "draft",
        },
        {
          id: "scenario-two",
          title: "Scenario two",
          description: "Second scenario.",
          category: "negative",
          requiresClarification: false,
          approvalStatus: "draft",
        },
      ],
      testCases: [{
        id: "case-stale",
        scenarioId: "scenario-one",
        title: "Stale case",
        steps: ["Perform the action."],
        expectedResult: "The action completes.",
        category: "positive",
        status: "draft",
      }],
      status: "draft",
    });

    const response = await fetch(`${baseUrl}/reviews/${record.id}/scenarios/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approved", scenarioId: "scenario-one" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.review.scenarios.map((scenario: { approvalStatus: string }) => scenario.approvalStatus))
      .toEqual(["approved", "draft"]);
    expect(body.review.testCases).toHaveLength(1);
    expect(body.review.testCasesStale).toBe(true);
  });

  it("adds a manual scenario, preserves its ID on edit, and resets approval to Pending Review", async () => {
    const story = services.store.listStories()[0];
    if (!story) throw new Error("The in-memory mock story was not seeded.");
    const record = services.store.saveReview({
      userStory: story,
      gaps: [],
      scenarios: [],
      testCases: [],
      status: "draft",
      analysis: {
        summary: "Analysis",
        gaps: [],
        businessRules: [],
        dependencies: [],
        validations: [],
        missingRequirements: [],
        ambiguities: [],
        questions: [],
        risks: [],
        recommendations: [],
      },
    });
    const scenarioDraft = {
      title: "Verify profile update",
      description: "Save a valid profile change.",
      category: "positive",
      requiresClarification: false,
      requirementReference: "AC 1",
      priority: "high",
      expectedOutcome: "The updated profile is shown.",
    };
    const added = await fetch(`${baseUrl}/reviews/${record.id}/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(scenarioDraft),
    });
    const addedRecord = await added.json();
    expect(added.status).toBe(201);
    expect(addedRecord.review.scenarios[0]).toMatchObject({
      ...scenarioDraft,
      approvalStatus: "pending-review",
    });
    const scenarioId = addedRecord.review.scenarios[0].id;

    const approved = await fetch(`${baseUrl}/reviews/${addedRecord.id}/scenarios/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approved", scenarioId }),
    }).then((result) => result.json());
    const changed = await fetch(`${baseUrl}/reviews/${approved.id}/scenarios/${scenarioId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...scenarioDraft, title: "Verify edited profile update" }),
    });
    const changedRecord = await changed.json();

    expect(changed.status).toBe(200);
    expect(changedRecord.review.scenarios[0]).toMatchObject({
      id: scenarioId,
      title: "Verify edited profile update",
      approvalStatus: "pending-review",
    });
    expect((await fetch(`${baseUrl}/stories/${story.id}/reviews`).then((result) => result.json())).length)
      .toBeGreaterThanOrEqual(3);
  });

  it("requires explicit confirmation before deleting scenarios with linked cases and keeps previous versions", async () => {
    const story = services.store.listStories()[0];
    if (!story) throw new Error("The in-memory mock story was not seeded.");
    const record = services.store.saveReview({
      userStory: story,
      gaps: [],
      scenarios: [
        { id: "scenario-delete", title: "Delete me", description: "Linked scenario.", category: "positive", requiresClarification: false, approvalStatus: "approved" },
        { id: "scenario-bulk", title: "Delete too", description: "Another selected scenario.", category: "negative", requiresClarification: false, approvalStatus: "approved" },
        { id: "scenario-keep", title: "Keep me", description: "Unrelated scenario.", category: "negative", requiresClarification: false, approvalStatus: "approved" },
      ],
      testCases: [
        { id: "case-delete", scenarioId: "scenario-delete", title: "Linked case", steps: ["step"], expectedResult: "result", category: "positive", status: "draft" },
        { id: "case-bulk", scenarioId: "scenario-bulk", title: "Second linked case", steps: ["step"], expectedResult: "result", category: "negative", status: "draft" },
        { id: "case-keep", scenarioId: "scenario-keep", title: "Unrelated case", steps: ["step"], expectedResult: "result", category: "negative", status: "draft" },
      ],
      status: "draft",
    });
    const deleteUrl = `${baseUrl}/reviews/${record.id}/scenarios`;
    const blocked = await fetch(deleteUrl, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenarioIds: ["scenario-delete", "scenario-bulk"] }),
    });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toContain("2 linked test case");

    const deleted = await fetch(deleteUrl, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenarioIds: ["scenario-delete", "scenario-bulk"], removeLinkedTestCases: true }),
    });
    const deletedRecord = await deleted.json();
    expect(deleted.status).toBe(200);
    expect(deletedRecord.review.scenarios.map((scenario: { id: string }) => scenario.id)).toEqual(["scenario-keep"]);
    expect(deletedRecord.review.testCases.map((testCase: { id: string }) => testCase.id)).toEqual(["case-keep"]);
    const history = await fetch(`${baseUrl}/stories/${story.id}/reviews`).then((result) => result.json());
    expect(history.find((item: { id: string }) => item.id === record.id).review.scenarios)
      .toHaveLength(3);
  });

  it("rejects approval of a scenario flagged for requirement clarification", async () => {
    const story = services.store.listStories()[0];
    if (!story) throw new Error("The in-memory mock story was not seeded.");
    const record = services.store.saveReview({
      userStory: story,
      gaps: [],
      scenarios: [{
        id: "scenario-clarify",
        title: "Unclear scenario",
        description: "Requires clarification.",
        category: "positive",
        requiresClarification: true,
        requirementReference: "AC 1",
        clarificationNote: "What is the allowed range?",
        approvalStatus: "pending-review",
      }],
      testCases: [],
      status: "draft",
    });
    const response = await fetch(`${baseUrl}/reviews/${record.id}/scenarios/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approved", scenarioId: "scenario-clarify" }),
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("Resolve the requirement clarification");
  });

  it("requires confirmation before replacing existing scenario or test-case records", async () => {
    const story = services.store.listStories()[0];
    if (!story) throw new Error("The in-memory mock story was not seeded.");
    services.store.saveReview({
      userStory: story,
      gaps: [],
      scenarios: [{
        id: "scenario-existing",
        title: "Existing scenario",
        description: "Existing reviewed content.",
        category: "positive",
        requiresClarification: false,
        approvalStatus: "approved",
      }],
      testCases: [],
      status: "draft",
      analysis: {
        summary: "Analysis",
        gaps: [],
        businessRules: [],
        dependencies: [],
        validations: [],
        missingRequirements: [],
        ambiguities: [],
        questions: [],
        risks: [],
        recommendations: [],
      },
    });
    const response = await fetch(`${baseUrl}/stories/${story.id}/scenarios`, { method: "POST" });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("Confirm that you want to replace the current set");
  });
});
