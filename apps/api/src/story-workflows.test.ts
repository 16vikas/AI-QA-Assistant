import { once } from "node:events";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createAppServices } from "./services.js";
import { QaStore } from "./storage/sqlite-store.js";

describe("story-scoped AI workflow routes", () => {
  const services = createAppServices(new QaStore(":memory:"));
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createApp(services).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("The story-workflow API did not start on a TCP port.");
    }
    baseUrl = `http://127.0.0.1:${address.port}/api`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    services.store.close();
  });

  it("isolates each story through analysis, scenarios, approvals, and test-case generation", async () => {
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const modelStoryIds: string[] = [];
    const testCaseScenarioIds: string[][] = [];
    const analysisCalls = new Map<string, number>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const requestUrl = String(input);
      if (!requestUrl.endsWith("/api/chat")) {
        return nativeFetch(input, init);
      }

      const requestBody = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
        format: { required: string[] };
      };
      const modelInput = JSON.parse(requestBody.messages.find((message) => message.role === "user")?.content ?? "{}") as {
        id?: string;
        story?: { id: string };
        scenarios?: Array<{ id: string }>;
      };
      const storyId = modelInput.story?.id ?? modelInput.id;
      if (!storyId) {
        throw new Error("Expected each Ollama workflow request to include its User Story.");
      }
      modelStoryIds.push(storyId);

      let output: Record<string, unknown>;
      if (requestBody.format.required.includes("gaps")) {
        const analysisCount = (analysisCalls.get(storyId) ?? 0) + 1;
        analysisCalls.set(storyId, analysisCount);
        output = {
          summary: `${analysisCount > 1 ? "Updated analysis" : "Analysis"} for ${storyId}`,
          gaps: [],
          businessRules: [],
          dependencies: [],
          validations: [],
          missingRequirements: [],
          ambiguities: [],
          questions: [],
          risks: [],
          recommendations: [],
        };
      } else if (requestBody.format.required.includes("scenarios")) {
        output = {
          scenarios: [1, 2].map((number) => ({
            title: `${storyId} scenario ${number}`,
            description: `Scenario ${number} for ${storyId} only.`,
            category: "positive",
            requirementReference: null,
            priority: null,
            expectedOutcome: `Expected for ${storyId}, scenario ${number}.`,
            requiresClarification: false,
          })),
        };
      } else if (requestBody.format.required.includes("findings")) {
        output = { summary: `Review for ${storyId}`, findings: [] };
      } else {
        testCaseScenarioIds.push(
          (modelInput.scenarios as Array<{ id: string }> | undefined)?.map((scenario) => scenario.id) ?? [],
        );
        output = {
          testCases: [{
            scenarioIndex: 0,
            title: `${storyId} test case`,
            preconditions: [],
            testData: [],
            steps: [`Perform ${storyId} action.`],
            expectedResult: `Result for ${storyId}.`,
            category: "positive",
            priority: null,
            requirementReference: null,
          }],
        };
      }
      return new Response(JSON.stringify({
        message: { content: JSON.stringify(output) },
        done_reason: "stop",
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    async function post(path: string, body?: unknown) {
      return fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    }

    try {
      const missingAnalysisScenarios = await post("/stories/MOCK-101/scenarios");
      expect(missingAnalysisScenarios.status).toBe(409);
      expect((await missingAnalysisScenarios.json()).error).toBe("Please complete Requirement Analysis first.");
      const missingAnalysisCases = await post("/stories/MOCK-101/test-cases");
      expect(missingAnalysisCases.status).toBe(409);
      expect((await missingAnalysisCases.json()).error)
        .toBe("Requirement Analysis is pending. Please complete it before generating Test Cases.");
      expect(modelStoryIds).toEqual([]);

      for (const storyId of ["MOCK-101", "MOCK-102", "MOCK-103"]) {
        const analysisResponse = await post(`/stories/${storyId}/analysis`);
        expect(analysisResponse.status).toBe(200);
        const analysisRecord = await analysisResponse.json();
        expect(analysisRecord.storyId).toBe(storyId);
        expect(analysisRecord.review.analysis.summary).toBe(`Analysis for ${storyId}`);
        expect(analysisRecord.review.workflowTimestamps.analysisGeneratedAt).toBeTruthy();
      }

      for (const storyId of ["MOCK-102", "MOCK-103"]) {
        const scenarioResponse = await post(`/stories/${storyId}/scenarios`);
        expect(scenarioResponse.status).toBe(200);
        const scenarioRecord = await scenarioResponse.json();
        expect(scenarioRecord.storyId).toBe(storyId);
        expect(scenarioRecord.review.scenarios[0]).toMatchObject({
          id: `${storyId}-scenario-1`,
          title: `${storyId} scenario 1`,
          approvalStatus: "pending-review",
        });
        expect(scenarioRecord.review.scenarios[1]).toMatchObject({
          id: `${storyId}-scenario-2`,
          approvalStatus: "pending-review",
        });
        const unapprovedCases = await post(`/stories/${storyId}/test-cases`);
        expect(unapprovedCases.status).toBe(409);
        expect((await unapprovedCases.json()).error)
          .toBe("Please review and approve at least one scenario before generating Test Cases.");

        const approvalResponse = await post(
          `/reviews/${scenarioRecord.id}/scenarios/decision`,
          { decision: "approved", scenarioId: `${storyId}-scenario-1` },
        );
        expect(approvalResponse.status).toBe(200);
        const approvedRecord = await approvalResponse.json();
        expect(approvedRecord.storyId).toBe(storyId);
        expect(approvedRecord.review.scenarios[0].approvalStatus).toBe("approved");

        const testCaseResponse = await post(`/stories/${storyId}/test-cases`);
        expect(testCaseResponse.status).toBe(200);
        const testCaseRecord = await testCaseResponse.json();
        expect(testCaseRecord.storyId).toBe(storyId);
        expect(testCaseRecord.review.testCases[0]).toMatchObject({
          id: `${storyId}-test-1`,
          scenarioId: `${storyId}-scenario-1`,
          title: `${storyId} test case`,
        });

        const testReviewResponse = await post(`/stories/${storyId}/test-case-review`);
        expect(testReviewResponse.status).toBe(200);
        const testReviewRecord = await testReviewResponse.json();
        expect(testReviewRecord.storyId).toBe(storyId);
        expect(testReviewRecord.status).toBe("in-review");
        expect(testReviewRecord.review.workflowTimestamps.testCaseReviewedAt).toBeTruthy();
        expect(testCaseScenarioIds.at(-1)).toEqual([`${storyId}-scenario-1`]);
        expect(testReviewRecord.review.testCasesStale).toBe(false);
      }

      const regeneratedAnalysis = await post("/stories/MOCK-102/analysis");
      expect(regeneratedAnalysis.status).toBe(200);
      const regeneratedRecord = await regeneratedAnalysis.json();
      expect(regeneratedRecord.review.analysis.summary).toBe("Updated analysis for MOCK-102");
      expect(regeneratedRecord.review.scenarios.map((scenario: { approvalStatus: string }) => scenario.approvalStatus))
        .toEqual(["pending-review", "pending-review"]);
      expect(regeneratedRecord.review.testCases).toHaveLength(1);
      expect(regeneratedRecord.review.analysisChangedSinceScenarios).toBe(true);
      expect(regeneratedRecord.review.testCasesStale).toBe(true);

      for (const storyId of ["MOCK-102", "MOCK-103"]) {
        const history = await fetch(`${baseUrl}/stories/${storyId}/reviews`).then((res) => res.json());
        expect(history).toHaveLength(storyId === "MOCK-102" ? 6 : 5);
        expect(history.every((record: { storyId: string }) => record.storyId === storyId)).toBe(true);
        const latest = history[0];
        expect(latest.review.scenarios[0].id).toBe(`${storyId}-scenario-1`);
        expect(latest.review.testCases[0].scenarioId).toBe(`${storyId}-scenario-1`);
        expect(latest.review.scenarios[1].approvalStatus).toBe("pending-review");
        expect(latest.review.findings).toEqual([]);
        if (storyId === "MOCK-102") {
          expect(history[1].review.scenarios[0].approvalStatus).toBe("approved");
          expect(history[1].review.testCases).toHaveLength(1);
        }
      }
      expect(modelStoryIds).toEqual([
        "MOCK-101", "MOCK-102", "MOCK-103",
        "MOCK-102", "MOCK-102", "MOCK-102",
        "MOCK-103", "MOCK-103", "MOCK-103",
        "MOCK-102",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
