import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockAzureDevOpsService } from "../modules/azure-devops/mock-service.js";
import { QaStore } from "./sqlite-store.js";

describe("QaStore", () => {
  let temporaryDirectory: string | undefined;
  let stores: QaStore[] = [];

  afterEach(() => {
    for (const store of stores) {
      store.close();
    }
    stores = [];
    if (temporaryDirectory) {
      rmSync(temporaryDirectory, { recursive: true, force: true });
      temporaryDirectory = undefined;
    }
  });

  it("persists mock stories and versioned reviews across database reopen", async () => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "qa-assistant-test-"));
    const databasePath = join(temporaryDirectory, "assistant.sqlite");
    const firstStore = new QaStore(databasePath);
    stores.push(firstStore);
    const mockAzure = new MockAzureDevOpsService(firstStore);
    const sync = await mockAzure.syncAssignedStories();
    expect(sync.source).toBe("mock");
    expect(sync.connectionState).toBe("not-connected");
    expect(sync.items.every((story) => story.source === "mock")).toBe(true);

    const story = firstStore.getStory("MOCK-102");
    expect(story).toBeDefined();
    const review = {
      userStory: story!,
      gaps: [],
      scenarios: [],
      testCases: [],
      status: "draft" as const,
      analysis: {
        summary: "Analysis saved locally.",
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
    };
    firstStore.saveReview(review);
    firstStore.saveReview(review);
    firstStore.close();
    stores = [];

    const reopenedStore = new QaStore(databasePath);
    stores.push(reopenedStore);
    const latest = reopenedStore.getLatestReview("MOCK-102");
    expect(latest?.version).toBe(2);
    expect(latest?.review.analysis?.summary).toBe("Analysis saved locally.");
    expect(reopenedStore.getLastSyncAt()).toBe(sync.lastSyncedAt);
    expect(reopenedStore.getSettings().azureDevOps.connectionState).toBe("not-connected");
  });

  it("creates independent in-memory stores for automated tests", () => {
    const store = new QaStore(":memory:");
    stores.push(store);
    expect(store.listStories()).toEqual([]);
    expect(store.getDashboardMetrics()).toMatchObject({
      assignedStories: 0,
      testCaseCoveragePercent: null,
    });
  });

  it("persists encrypted provider credentials and Azure connection configuration", () => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "qa-assistant-config-"));
    const databasePath = join(temporaryDirectory, "assistant.sqlite");
    const firstStore = new QaStore(databasePath);
    stores.push(firstStore);
    firstStore.saveSecret("ai:openai", "encrypted-payload");
    firstStore.saveAiProviderProfile({
      id: "openai",
      provider: "openai",
      model: "configured-model",
      baseUrl: "https://api.example.test/v1",
      isDefault: true,
      connectionState: "connected",
      cloudDataAuthorized: true,
      lastTestedAt: "2026-01-01T00:00:00.000Z",
    });
    firstStore.saveAzureDevOpsConfig({
      organizationUrl: "https://dev.azure.com/example",
      project: "Project",
      qaUserIdentity: "qa@example.test",
      connectionState: "connected",
      dataSource: "azure-devops",
      permissions: {
        readStories: true,
        fetchLinkedBugs: true,
        createBugs: false,
        linkBugs: false,
        testPlans: true,
      },
    }, "encrypted-pat");
    firstStore.close();
    stores = [];

    const reopenedStore = new QaStore(databasePath);
    stores.push(reopenedStore);
    const savedProviders = reopenedStore.getAiProviderSettings();
    expect(savedProviders.defaultProviderId).toBe("openai");
    expect(savedProviders.providers).toEqual(expect.arrayContaining([expect.objectContaining({
      id: "openai",
      model: "configured-model",
      connectionState: "connected",
      hasApiKey: true,
    })]));
    expect(reopenedStore.getSecret("ai:openai")).toBe("encrypted-payload");
    expect(reopenedStore.getAzureDevOpsConfig()).toMatchObject({
      project: "Project",
      connectionState: "connected",
      hasPat: true,
    });
    expect(reopenedStore.getSecret("azure-devops:pat")).toBe("encrypted-pat");
  });

  it("does not relabel cached Azure stories as mock after disconnect", () => {
    const store = new QaStore(":memory:");
    stores.push(store);
    const story = {
      id: "123",
      title: "Live Azure story",
      description: "A story from the configured organization.",
      acceptanceCriteria: ["A verified criterion."],
      assignedTo: "qa@example.test",
      state: "Active",
      priority: null,
      iterationPath: null,
      workItemUrl: "https://dev.azure.com/org/project/_apis/wit/workItems/123",
      source: "azure-devops" as const,
      lastSyncedAt: new Date().toISOString(),
      metadata: {},
    };
    store.saveAzureStories([story]);
    store.saveReview({
      userStory: {
        id: story.id,
        title: story.title,
        description: story.description,
        acceptanceCriteria: story.acceptanceCriteria,
      },
      gaps: [],
      scenarios: [],
      testCases: [],
      status: "draft",
    });

    expect(store.getStory(story.id)?.source).toBe("azure-devops");
    expect(store.listStories().some((item) => item.id === story.id)).toBe(false);
  });
});
