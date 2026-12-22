import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserStory } from "@ai-qa-assistant/shared";
import {
  analyzeStory,
  generateStoryScenarios,
  generateStoryTestCases,
  prepareBugReport,
  prepareReleaseReport,
  reviewStoryTestCases,
} from "./index.js";

const story: UserStory = {
  id: "MOCK-102",
  title: "Reset a forgotten password",
  description: "As a registered user, I want to reset my password.",
  acceptanceCriteria: ["A reset link is sent to the registered email address."],
};

function mockModel(content: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        message: { content: JSON.stringify(content) },
        done_reason: "stop",
      }),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("local AI workflows", () => {
  it("generates structured requirement analysis and links gaps to the story", async () => {
    const fetchMock = mockModel({
      summary: "Review the reset-link requirement.",
      gaps: [
        {
          title: "Link expiry unspecified",
          description: "No reset-link validity duration is stated.",
          severity: "medium",
          clarificationQuestion: "How long should the reset link remain valid?",
        },
      ],
      businessRules: ["A reset link is sent to the registered email address."],
      dependencies: [],
      validations: [],
      missingRequirements: ["Reset-link expiry duration"],
      ambiguities: [],
      questions: ["How long should the reset link remain valid?"],
      risks: [],
      recommendations: [],
    });

    const analysis = await analyzeStory(story);
    const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);

    expect(analysis.gaps[0].id).toBe("MOCK-102-analysis-gap-1");
    expect(analysis.gaps[0].clarificationQuestion).toContain("How long");
    expect(requestBody.model).toBe("qwen3:4b");
    expect(requestBody.think).toBe(false);
    expect(requestBody.messages[1].content).toContain(story.title);
  });

  it("generates applicable scenarios without approving them", async () => {
    mockModel({
      scenarios: [
        {
          title: "Request reset link",
          description: "Request a link for a registered email.",
          category: "positive",
          requirementReference: story.acceptanceCriteria[0],
          priority: null,
          expectedOutcome: "A reset link is sent.",
          requiresClarification: false,
        },
      ],
    });
    const analysis = {
      summary: "Analyze reset link delivery.",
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

    const scenarios = await generateStoryScenarios(story, analysis);
    expect(scenarios[0]).toMatchObject({
      id: "MOCK-102-scenario-1",
      category: "positive",
    });
    expect(scenarios[0].approvalStatus).toBeUndefined();
  });

  it("maps generated test cases to the supplied scenario index", async () => {
    mockModel({
      testCases: [
        {
          scenarioIndex: 0,
          title: "Request a reset link",
          preconditions: [],
          testData: [],
          steps: ["Submit a reset request for the registered address."],
          expectedResult: "A reset link is sent.",
          category: "positive",
          priority: null,
          requirementReference: story.acceptanceCriteria[0],
        },
      ],
    });
    const scenarios = [
      {
        id: "MOCK-102-scenario-1",
        title: "Request reset link",
        description: "Request a link for a registered email.",
        category: "positive" as const,
        requiresClarification: false,
      },
    ];

    const testCases = await generateStoryTestCases(story, scenarios);
    expect(testCases[0]).toMatchObject({
      id: "MOCK-102-test-1",
      scenarioId: "MOCK-102-scenario-1",
      status: "draft",
      preconditions: [],
      testData: [],
    });
  });

  it("returns review findings without approving test cases", async () => {
    mockModel({
      summary: "Expected result is incomplete.",
      findings: [
        {
          testCaseIndex: 0,
          category: "unclear-expected-result",
          severity: "medium",
          description: "The result does not state what the user sees.",
          suggestion: "Clarify the observable result from the source requirement.",
        },
      ],
    });
    const result = await reviewStoryTestCases(story, [
      {
        id: "MOCK-102-test-1",
        scenarioId: "MOCK-102-scenario-1",
        title: "Request reset link",
        steps: ["Submit a reset request."],
        expectedResult: "The request completes.",
        category: "positive",
        status: "draft",
      },
    ]);

    expect(result.findings[0].testCaseId).toBe("MOCK-102-test-1");
    expect(result.findings[0].category).toBe("unclear-expected-result");
  });

  it("keeps unavailable bug facts null and asks follow-up questions", async () => {
    mockModel({
      title: "Reset link is not sent",
      description: "The reported issue concerns reset link delivery.",
      preconditions: null,
      steps: [],
      expectedResult: null,
      actualResult: null,
      environment: null,
      severity: null,
      priority: null,
      missingInformation: ["Actual result", "Environment"],
      followUpQuestions: ["What happened after the reset request?"],
    });

    const report = await prepareBugReport("The reset link did not arrive.");
    expect(report.actualResult).toBeNull();
    expect(report.steps).toEqual([]);
    expect(report.followUpQuestions).toHaveLength(1);
  });

  it("builds release report content from provided records", async () => {
    mockModel({
      overview: "Draft QA report based on local records.",
      scope: "MOCK-102 only.",
      storySummary: "One sample story is in scope.",
      testingSummary: "Execution evidence is unavailable.",
      defectsSummary: "One local AI bug draft exists.",
      validationSummary: "No test execution was recorded.",
      knownIssues: ["Azure DevOps is not connected."],
    });

    const report = await prepareReleaseReport("Sprint 1", {
      storySource: "MOCK",
      executionEvidenceAvailable: false,
    });
    expect(report.testingSummary).toContain("unavailable");
    expect(report.knownIssues).toContain("Azure DevOps is not connected.");
  });

  it("rejects malformed or schema-invalid AI output instead of fabricating results", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: { content: "not JSON" } })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(analyzeStory(story)).rejects.toMatchObject({ code: "invalid_json" });
  });
});
