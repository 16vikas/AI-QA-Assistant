import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ApplicationSettings,
  AssignedUserStory,
  QaReview,
  RequirementAnalysis,
  TestScenario,
} from "@ai-qa-assistant/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { exportQaReviewToExcel, exportQaReviewsToExcel } from "./excel-export";
import { createQaSignOffDocx } from "./qa-signoff-docx";

vi.mock("./excel-export", () => ({
  exportQaReviewToExcel: vi.fn(),
  exportQaReviewsToExcel: vi.fn(),
}));
vi.mock("./qa-signoff-docx", () => ({ createQaSignOffDocx: vi.fn() }));

const stories: AssignedUserStory[] = [
  {
    id: "MOCK-101",
    title: "Lifeguard weekly availability",
    description: "As a lifeguard, I want to mark myself unavailable for a week.",
    acceptanceCriteria: ["An unavailable lifeguard remains unavailable for the week."],
    assignedTo: "mock.qa@example.test",
    state: "Active",
    priority: 2,
    iterationPath: "Sample Sprint",
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: {},
  },
  {
    id: "MOCK-102",
    title: "Password reset",
    description: "As a user, I can reset my password.",
    acceptanceCriteria: ["A reset link is sent to my registered email."],
    assignedTo: "mock.qa@example.test",
    state: "New",
    priority: 2,
    iterationPath: "Sample Sprint",
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: {},
  },
  {
    id: "MOCK-103",
    title: "Update profile email",
    description: "As a user, I can update my profile email.",
    acceptanceCriteria: ["A valid email address can be saved."],
    assignedTo: "mock.qa@example.test",
    state: "Active",
    priority: 3,
    iterationPath: "Sample Sprint",
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: {},
  },
];

const settings: ApplicationSettings = {
  azureDevOps: {
    organizationUrl: "",
    project: "",
    qaUserIdentity: "",
    connectionState: "not-connected",
    dataSource: "mock",
  },
  user: { displayName: "", email: "" },
};

function createAnalysis(storyId: string): RequirementAnalysis {
  return {
    summary: `Analysis for ${storyId}`,
    gaps: [{
      id: `${storyId}-gap-1`,
      title: `${storyId} gap`,
      description: `Gap scoped to ${storyId}.`,
      severity: "medium",
      clarificationQuestion: `Clarify ${storyId}.`,
    }],
    businessRules: [],
    dependencies: [],
    validations: [],
    missingRequirements: [],
    ambiguities: [],
    questions: [`Question for ${storyId}`],
    risks: [],
    recommendations: [],
  };
}

function createStoryScenario(storyId: string, approvalStatus: TestScenario["approvalStatus"] = "pending-review"): TestScenario {
  return {
    id: `${storyId}-scenario-1`,
    title: `${storyId} Scenario`,
    description: `Scenario belonging only to ${storyId}.`,
    category: "positive",
    requiresClarification: false,
    approvalStatus,
  };
}

function createReview(storyId: string, options: { analysis?: boolean; scenarios?: TestScenario[]; testCases?: boolean } = {}): QaReview {
  const story = stories.find((item) => item.id === storyId);
  if (!story) throw new Error(`Unknown mock story ${storyId}.`);
  const scenarios = options.scenarios ?? [];
  return {
    userStory: {
      id: story.id,
      title: story.title,
      description: story.description,
      acceptanceCriteria: story.acceptanceCriteria,
    },
    gaps: options.analysis ? createAnalysis(storyId).gaps : [],
    scenarios,
    testCases: options.testCases && scenarios.length > 0 ? [{
      id: `${storyId}-test-1`,
      scenarioId: scenarios[0].id,
      title: `${storyId} Case`,
      steps: [`Perform ${storyId} action.`],
      expectedResult: `Expected result for ${storyId}.`,
      category: "positive",
      status: "draft",
    }] : [],
    status: "draft",
    ...(options.analysis ? { analysis: createAnalysis(storyId) } : {}),
  };
}

interface ApiCall {
  path: string;
  method: string;
  body: Record<string, unknown> | null;
}

function response(data: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => data };
}

function setupMockApi(
  initial: Record<string, QaReview> = {},
  options: {
    providerTestError?: string;
    providerTestErrorCode?: string;
    providerUpstreamStatus?: number;
    providerResponseStatus?: number;
    providerDiagnosticCode?: string;
    providerTestNetworkFailure?: boolean;
  } = {},
) {
  const savedRecords = new Map<string, Array<{
    id: string;
    storyId: string;
    version: number;
    status: QaReview["status"];
    review: QaReview;
    createdAt: string;
    updatedAt: string;
  }>>();
  const calls: ApiCall[] = [];
  let savedProviderProfiles = [{
    id: "ollama",
    provider: "ollama",
    model: "qwen3:4b",
    baseUrl: "http://127.0.0.1:11434",
    isDefault: true,
    connectionState: "not-tested",
    hasApiKey: false,
    cloudDataAuthorized: false,
    lastTestedAt: null,
  }];
  let savedAzureConfig = {
    organizationUrl: "",
    project: "",
    qaUserIdentity: "",
    connectionState: "Not Connected",
    source: "MOCK",
    writeOperationsEnabled: false,
    hasPat: false,
  };

  function appendVersion(storyId: string, review: QaReview) {
    const records = savedRecords.get(storyId) ?? [];
    const version = (records[0]?.version ?? 0) + 1;
    const record = {
      id: `${storyId}-review-${version}`,
      storyId,
      version,
      status: review.status,
      review: { ...review, version },
      createdAt: new Date(1_700_000_000_000 + version * 1000).toISOString(),
      updatedAt: new Date(1_700_000_000_000 + version * 1000).toISOString(),
    };
    savedRecords.set(storyId, [record, ...records]);
    return record;
  }

  for (const [storyId, review] of Object.entries(initial)) appendVersion(storyId, review);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api/, "");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ path, method, body });

    if (path === "/stories" && method === "GET") {
      return response({ items: stories, source: "MOCK", connectionState: "Not Connected", lastSyncedAt: null });
    }
    if (path === "/dashboard") {
      return response({
        metrics: {
          assignedStories: stories.length,
          storiesAnalyzed: 0,
          storiesWithGeneratedTests: 0,
          storiesPendingReview: 0,
          storiesReadyForTesting: 0,
          savedBugDrafts: 0,
          testCaseCoveragePercent: null,
        },
        source: "Local records and MOCK assigned stories",
        azureDevOps: { connectionState: "Not Connected", liveExecutionDataAvailable: false, message: "No live data." },
      });
    }
    if (path === "/settings") return response(settings);
    if (path === "/ai/providers" && method === "GET") return response({
      providers: savedProviderProfiles,
      defaultProviderId: savedProviderProfiles.find((profile) => profile.isDefault)?.id ?? "ollama",
    });
    if (path.startsWith("/ai/providers/") && method === "PUT" && body) {
      const id = path.split("/").pop() ?? "";
      const profile = {
        ...body,
        id,
        isDefault: savedProviderProfiles.find((item) => item.id === id)?.isDefault ?? false,
        hasApiKey: Boolean(body.apiKey) || savedProviderProfiles.find((item) => item.id === id)?.hasApiKey === true,
        connectionState: "not-tested",
        lastTestedAt: null,
      } as typeof savedProviderProfiles[number];
      savedProviderProfiles = [...savedProviderProfiles.filter((item) => item.id !== id), profile];
      return response(profile);
    }
    if (path === "/ai/providers/test" && method === "POST") {
      if (options.providerTestNetworkFailure) throw new Error("Failed to fetch");
      return options.providerTestError
        ? response({
          error: options.providerTestError,
          code: options.providerTestErrorCode ?? "upstream",
          ...(options.providerUpstreamStatus === undefined ? {} : { upstreamStatus: options.providerUpstreamStatus }),
          provider: "openai",
          ...(options.providerDiagnosticCode ? { diagnosticCode: options.providerDiagnosticCode } : {}),
        }, false, options.providerResponseStatus ?? 502)
        : response({ connectionState: "connected", availableModelCount: 1 });
    }
    if (path.endsWith("/default") && method === "POST") {
      const pathParts = path.split("/");
      const id = pathParts[pathParts.length - 2];
      savedProviderProfiles = savedProviderProfiles.map((profile) => ({ ...profile, isDefault: profile.id === id }));
      return response(savedProviderProfiles.find((profile) => profile.id === id));
    }
    if (path.startsWith("/ai/providers/") && method === "DELETE") {
      savedProviderProfiles = savedProviderProfiles.filter((profile) => profile.id !== path.split("/").pop());
      return response({ providers: savedProviderProfiles, defaultProviderId: "ollama" });
    }
    if (path === "/azure-devops/config" && method === "GET") return response(savedAzureConfig);
    if (path === "/azure-devops/config" && method === "PUT" && body) {
      savedAzureConfig = {
        ...savedAzureConfig,
        organizationUrl: String(body.organizationUrl),
        project: String(body.project),
        qaUserIdentity: String(body.qaUserIdentity),
        hasPat: Boolean(body.pat) || savedAzureConfig.hasPat,
      };
      return response(savedAzureConfig);
    }
    if (path === "/azure-devops/test" && method === "POST") {
      savedAzureConfig = { ...savedAzureConfig, connectionState: "Connected", source: "AZURE_DEVOPS", hasPat: true };
      return response(savedAzureConfig);
    }
    if (path === "/azure-devops/disconnect" && method === "POST") {
      savedAzureConfig = { ...savedAzureConfig, connectionState: "Not Connected", source: "MOCK", hasPat: false };
      return response(savedAzureConfig);
    }
    if (path === "/bugs") return response({ items: [], source: "Local AI bug drafts", azureDevOpsConnection: "Not Connected" });
    if (path === "/reports") return response([]);
    if (path === "/azure-devops/status") return response({ connectionState: "Not Connected", source: "MOCK" });

    const storyReviewMatch = path.match(/^\/stories\/([^/]+)\/reviews$/);
    if (storyReviewMatch && method === "GET") return response(savedRecords.get(decodeURIComponent(storyReviewMatch[1])) ?? []);

    const storyOperationMatch = path.match(/^\/stories\/([^/]+)\/(analysis|scenarios|test-cases|test-case-review)$/);
    if (storyOperationMatch && method === "POST") {
      const storyId = decodeURIComponent(storyOperationMatch[1]);
      const operation = storyOperationMatch[2];
      const previous = savedRecords.get(storyId)?.[0]?.review ?? createReview(storyId);
      if (operation === "analysis") {
        return response(appendVersion(storyId, {
          ...createReview(storyId, { analysis: true }),
          workflowTimestamps: { analysisGeneratedAt: new Date().toISOString() },
        }));
      }
      if (operation === "scenarios") {
        if (!previous.analysis) return response({ error: "Generate requirement analysis first." }, false, 409);
        const scenario = createStoryScenario(storyId);
        return response(appendVersion(storyId, {
          ...previous,
          scenarios: [{ ...scenario, approvalStatus: "pending-review" }],
          testCases: [],
          status: "draft",
          testCasesStale: false,
          workflowTimestamps: { ...previous.workflowTimestamps, scenariosGeneratedAt: new Date().toISOString() },
        }));
      }
      if (operation === "test-cases") {
        if (!previous.analysis) {
          return response({ error: "Requirement Analysis is pending. Please complete it before generating Test Cases." }, false, 409);
        }
        const approved = previous.scenarios.filter((scenario) => scenario.approvalStatus === "approved" && !scenario.requiresClarification);
        if (approved.length === 0) return response({ error: "Please review and approve at least one scenario before generating Test Cases." }, false, 409);
        const generatedReview = createReview(storyId, {
          analysis: true,
          scenarios: previous.scenarios,
          testCases: false,
        });
        generatedReview.testCases = [{
          id: `${storyId}-test-1`,
          scenarioId: approved[0]!.id,
          title: `${storyId} Case`,
          steps: [`Perform ${storyId} action.`],
          expectedResult: `Expected result for ${storyId}.`,
          category: "positive",
          status: "draft",
        }];
        return response(appendVersion(storyId, {
          ...generatedReview,
          testCasesStale: false,
          workflowTimestamps: { ...previous.workflowTimestamps, testCasesGeneratedAt: new Date().toISOString() },
        }));
      }
      if (previous.testCases.length === 0) return response({ error: "Generate test cases first." }, false, 409);
      return response(appendVersion(storyId, {
        ...previous,
        status: "in-review",
        findings: [],
        workflowTimestamps: { ...previous.workflowTimestamps, testCaseReviewedAt: new Date().toISOString() },
      }));
    }

    const scenarioDecisionMatch = path.match(/^\/reviews\/([^/]+)\/scenarios\/decision$/);
    if (scenarioDecisionMatch && method === "POST" && body) {
      const reviewId = decodeURIComponent(scenarioDecisionMatch[1]);
      const current = [...savedRecords.entries()].flatMap(([, records]) => records).find((record) => record.id === reviewId);
      if (!current) return response({ error: "Review not found." }, false, 404);
      const scenarios = current.review.scenarios.map((scenario) => ({
        ...scenario,
        approvalStatus: body.scenarioId && body.scenarioId !== scenario.id
          ? scenario.approvalStatus
          : body.decision as "approved" | "rejected",
      }));
      return response(appendVersion(current.storyId, {
        ...current.review,
        scenarios,
        testCases: current.review.testCases,
        status: "draft",
        testCasesStale: current.review.testCasesStale || current.review.testCases.length > 0,
        workflowTimestamps: {
          ...current.review.workflowTimestamps,
          testCaseReviewedAt: undefined,
        },
      }));
    }

    const scenarioCreateMatch = path.match(/^\/reviews\/([^/]+)\/scenarios$/);
    if (scenarioCreateMatch && method === "POST" && body) {
      const reviewId = decodeURIComponent(scenarioCreateMatch[1]!);
      const current = [...savedRecords.entries()].flatMap(([, records]) => records).find((record) => record.id === reviewId);
      if (!current) return response({ error: "Review not found." }, false, 404);
      const scenario = {
        id: `manual-scenario-${calls.length}`,
        ...body,
        approvalStatus: "pending-review",
      } as TestScenario;
      return response(appendVersion(current.storyId, {
        ...current.review,
        scenarios: [...current.review.scenarios, scenario],
        testCasesStale: current.review.testCasesStale || current.review.testCases.length > 0,
      }), true, 201);
    }

    const scenarioEditMatch = path.match(/^\/reviews\/([^/]+)\/scenarios\/([^/]+)$/);
    if (scenarioEditMatch && method === "PUT" && body) {
      const reviewId = decodeURIComponent(scenarioEditMatch[1]!);
      const scenarioId = decodeURIComponent(scenarioEditMatch[2]!);
      const current = [...savedRecords.entries()].flatMap(([, records]) => records).find((record) => record.id === reviewId);
      if (!current) return response({ error: "Review not found." }, false, 404);
      return response(appendVersion(current.storyId, {
        ...current.review,
        scenarios: current.review.scenarios.map((scenario) => scenario.id === scenarioId
          ? { ...scenario, ...body, id: scenarioId, approvalStatus: "pending-review" }
          : scenario),
        testCasesStale: current.review.testCasesStale || current.review.testCases.length > 0,
      }));
    }

    const scenarioDeleteMatch = path.match(/^\/reviews\/([^/]+)\/scenarios$/);
    if (scenarioDeleteMatch && method === "DELETE" && body) {
      const reviewId = decodeURIComponent(scenarioDeleteMatch[1]!);
      const current = [...savedRecords.entries()].flatMap(([, records]) => records).find((record) => record.id === reviewId);
      if (!current) return response({ error: "Review not found." }, false, 404);
      const scenarioIds = new Set((body.scenarioIds as string[]) ?? []);
      const linkedCases = current.review.testCases.filter((testCase) => scenarioIds.has(testCase.scenarioId));
      if (linkedCases.length > 0 && body.removeLinkedTestCases !== true) {
        return response({ error: `${linkedCases.length} linked test case(s) depend on selected scenarios.` }, false, 409);
      }
      return response(appendVersion(current.storyId, {
        ...current.review,
        scenarios: current.review.scenarios.filter((scenario) => !scenarioIds.has(scenario.id)),
        testCases: body.removeLinkedTestCases === true
          ? current.review.testCases.filter((testCase) => !scenarioIds.has(testCase.scenarioId))
          : current.review.testCases,
        testCasesStale: current.review.testCasesStale || linkedCases.length > 0,
      }));
    }

    const analysisEditMatch = path.match(/^\/reviews\/([^/]+)\/analysis$/);
    if (analysisEditMatch && method === "PUT" && body) {
      const reviewId = decodeURIComponent(analysisEditMatch[1]!);
      const current = [...savedRecords.entries()].flatMap(([, records]) => records).find((record) => record.id === reviewId);
      if (!current) return response({ error: "Review not found." }, false, 404);
      const analysis = body.analysis as RequirementAnalysis;
      const changed = JSON.stringify(current.review.analysis) !== JSON.stringify(analysis);
      return response(appendVersion(current.storyId, {
        ...current.review,
        analysis,
        gaps: analysis.gaps,
        scenarios: changed
          ? current.review.scenarios.map((scenario) => ({ ...scenario, approvalStatus: "pending-review" }))
          : current.review.scenarios,
        analysisChangedSinceScenarios: changed && current.review.scenarios.length > 0,
        testCasesStale: current.review.testCasesStale || (changed && current.review.testCases.length > 0),
      }));
    }

    if (path === "/bugs/assist" && method === "POST") {
      return response({
        id: "bug-draft-1",
        storyId: null,
        title: "AI draft",
        description: "Draft description",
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
        status: "draft",
        source: "ai-draft",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      });
    }
    return response({ error: `Unexpected test request: ${method} ${path}` }, false, 404);
  });

  vi.stubGlobal("fetch", fetchMock);
  return { calls, savedRecords, fetchMock };
}

function selectStories(ids: string[]) {
  for (const id of ids) fireEvent.click(screen.getByRole("checkbox", { name: `Select ${id}` }));
}

async function openAssignedStories() {
  await screen.findByRole("heading", { name: "Dashboard" });
  fireEvent.click(screen.getByRole("button", { name: "Assigned User Stories" }));
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  vi.mocked(exportQaReviewToExcel).mockReset().mockResolvedValue(undefined);
  vi.mocked(exportQaReviewsToExcel).mockReset().mockResolvedValue(undefined);
  vi.mocked(createQaSignOffDocx).mockReset().mockResolvedValue(new Blob(["docx"]));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("story-scoped QA workflow", () => {
  it("loads saved test cases from their story without showing dashboard metrics", async () => {
    const { calls } = setupMockApi({
      "MOCK-102": createReview("MOCK-102", {
        analysis: true,
        scenarios: [createStoryScenario("MOCK-102", "approved")],
        testCases: true,
      }),
    });
    window.history.replaceState(null, "", "/?page=test-cases&story=MOCK-102");
    render(<App />);

    expect(await screen.findByDisplayValue("MOCK-102 Case")).toBeTruthy();
    expect(calls.some((call) => call.path === "/stories/MOCK-102/reviews" && call.method === "GET")).toBe(true);
    expect(calls.some((call) => call.path === "/dashboard")).toBe(false);
    expect(screen.queryByText("Local records and MOCK assigned stories")).toBeNull();
  });

  it("generates one selected story through its test-case endpoint without refreshing dashboard metrics", async () => {
    const { calls, savedRecords } = setupMockApi({
      "MOCK-102": createReview("MOCK-102", {
        analysis: true,
        scenarios: [createStoryScenario("MOCK-102", "approved")],
      }),
    });
    render(<App />);
    await openAssignedStories();
    await waitFor(() => expect(calls.some((call) => call.path === "/dashboard")).toBe(true));
    calls.length = 0;
    selectStories(["MOCK-102"]);
    fireEvent.click(screen.getByRole("button", { name: "Generate Test Cases" }));

    await waitFor(() => expect(calls.some((call) =>
      call.method === "POST" && call.path === "/stories/MOCK-102/test-cases",
    )).toBe(true));
    expect(calls.some((call) => call.path === "/dashboard")).toBe(false);
    expect(savedRecords.get("MOCK-102")?.[0].storyId).toBe("MOCK-102");
    expect(savedRecords.get("MOCK-102")?.[0].review.testCases[0]?.scenarioId).toBe("MOCK-102-scenario-1");

    fireEvent.click(screen.getByRole("button", { name: "Test Case Generation" }));
    expect(await screen.findByDisplayValue("MOCK-102 Case")).toBeTruthy();
  });

  it("generates analysis only for selected MOCK-101 from Assigned User Stories", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    await openAssignedStories();

    selectStories(["MOCK-101"]);
    fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));

    expect(await screen.findByText("Generated · v1")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST" && call.path.endsWith("/analysis")).map((call) => call.path))
      .toEqual(["/stories/MOCK-101/analysis"]);
    fireEvent.click(screen.getByRole("button", { name: "Requirement Analysis" }));
    expect(await screen.findByText("Analysis for MOCK-101")).toBeTruthy();
  });

  it("analyzes MOCK-102 and MOCK-103 independently and shows separate analysis records", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    await openAssignedStories();

    selectStories(["MOCK-102", "MOCK-103"]);
    fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));

    await waitFor(() => expect(screen.getAllByText("Generated · v1")).toHaveLength(2));
    expect(calls.filter((call) => call.method === "POST" && call.path.endsWith("/analysis")).map((call) => call.path))
      .toEqual(["/stories/MOCK-102/analysis", "/stories/MOCK-103/analysis"]);
    fireEvent.click(screen.getByRole("button", { name: "Requirement Analysis" }));

    expect(await screen.findByText("Analysis for MOCK-102")).toBeTruthy();
    expect(screen.getByText("Analysis for MOCK-103")).toBeTruthy();
  });

  it("opens MOCK-103 analysis without showing MOCK-102 analysis", async () => {
    const { savedRecords } = setupMockApi({
      "MOCK-102": createReview("MOCK-102", { analysis: true }),
      "MOCK-103": createReview("MOCK-103", { analysis: true }),
    });
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-102", "MOCK-103"]);
    fireEvent.click(screen.getByRole("button", { name: "Requirement Analysis" }));
    expect(await screen.findByText("Analysis for MOCK-102")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /MOCK-103 · Update profile email/ }));

    expect(await screen.findByText("Analysis for MOCK-103")).toBeTruthy();
    expect(screen.queryByText("Analysis for MOCK-102")).toBeNull();
    expect(savedRecords.get("MOCK-102")?.[0].review.analysis?.summary).toBe("Analysis for MOCK-102");
  });

  it("cancels Requirement Analysis edits without persisting them", async () => {
    const { calls } = setupMockApi({
      "MOCK-101": createReview("MOCK-101", { analysis: true }),
    });
    window.history.replaceState(null, "", "/?page=analysis&story=MOCK-101");
    render(<App />);
    expect(await screen.findByText("Analysis for MOCK-101")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit Analysis" }));
    fireEvent.change(screen.getByLabelText("Analysis summary"), { target: { value: "Unsaved analysis edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel Editing" }));

    expect(screen.getByText("Analysis for MOCK-101")).toBeTruthy();
    expect(calls.some((call) => call.method === "PUT" && call.path.endsWith("/analysis"))).toBe(false);
  });

  it("adds, edits, cancels and individually deletes a scenario for the selected story", async () => {
    const { calls, savedRecords } = setupMockApi({
      "MOCK-101": createReview("MOCK-101", {
        analysis: true,
        scenarios: [createStoryScenario("MOCK-101", "approved")],
      }),
    });
    window.history.replaceState(null, "", "/?page=scenarios&story=MOCK-101");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);
    await screen.findByText("MOCK-101 Scenario");
    fireEvent.click(screen.getByRole("button", { name: "Add Scenario" }));
    fireEvent.change(screen.getByLabelText("Scenario title *"), { target: { value: "Manual scenario" } });
    fireEvent.change(screen.getByLabelText("Scenario description *"), { target: { value: "Manually added scenario details." } });
    fireEvent.change(screen.getByLabelText("Related Acceptance Criterion (ID or text)"), { target: { value: "AC 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Scenario" }));

    expect(await screen.findByText("Manual scenario")).toBeTruthy();
    let latest = savedRecords.get("MOCK-101")?.[0];
    expect(latest?.review.scenarios).toHaveLength(2);
    const manual = latest?.review.scenarios.find((scenario) => scenario.title === "Manual scenario");
    expect(manual?.approvalStatus).toBe("pending-review");
    if (!manual) throw new Error("The new scenario was not saved.");

    const manualCard = screen.getByText("Manual scenario").closest("article");
    if (!manualCard) throw new Error("The manual scenario card was not rendered.");
    fireEvent.click(within(manualCard).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Scenario title *"), { target: { value: "Unsaved scenario title" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Manual scenario")).toBeTruthy();
    expect(calls.some((call) => call.method === "PUT" && call.path.includes("/scenarios/"))).toBe(false);

    const savedManualCard = screen.getByText("Manual scenario").closest("article");
    if (!savedManualCard) throw new Error("The manual scenario card was not rendered after cancel.");
    fireEvent.click(within(savedManualCard).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Scenario title *"), { target: { value: "Edited scenario" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(await screen.findByText("Edited scenario")).toBeTruthy();
    latest = savedRecords.get("MOCK-101")?.[0];
    const edited = latest?.review.scenarios.find((scenario) => scenario.id === manual.id);
    expect(edited).toMatchObject({ id: manual.id, title: "Edited scenario", approvalStatus: "pending-review" });

    const editedCard = screen.getByText("Edited scenario").closest("article");
    if (!editedCard) throw new Error("The edited scenario card was not rendered.");
    fireEvent.click(within(editedCard).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path.endsWith("/scenarios"))).toBe(true));
    latest = savedRecords.get("MOCK-101")?.[0];
    expect(latest?.review.scenarios.map((scenario) => scenario.id)).toEqual(["MOCK-101-scenario-1"]);
  });

  it("bulk-deletes only selected scenarios from one User Story", async () => {
    const second = { ...createStoryScenario("MOCK-101", "pending-review"), id: "MOCK-101-scenario-2", title: "Second scenario" };
    const third = { ...createStoryScenario("MOCK-101", "pending-review"), id: "MOCK-101-scenario-3", title: "Third scenario" };
    const { calls, savedRecords } = setupMockApi({
      "MOCK-101": createReview("MOCK-101", {
        analysis: true,
        scenarios: [createStoryScenario("MOCK-101"), second, third],
      }),
    });
    window.history.replaceState(null, "", "/?page=scenarios&story=MOCK-101");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);
    await screen.findByText("Second scenario");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select scenario MOCK-101-scenario-1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select scenario MOCK-101-scenario-2" }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete Selected" }));

    await waitFor(() => expect(calls.some((call) =>
      call.method === "DELETE" &&
      Array.isArray(call.body?.scenarioIds) &&
      call.body?.scenarioIds.length === 2,
    )).toBe(true));
    expect(calls.find((call) => call.method === "DELETE")?.body?.scenarioIds)
      .toEqual(["MOCK-101-scenario-1", "MOCK-101-scenario-2"]);
    expect(savedRecords.get("MOCK-101")?.[0].review.scenarios.map((scenario) => scenario.id))
      .toEqual(["MOCK-101-scenario-3"]);
  });

  it("shows story progress from saved analysis, approvals and generated test cases", async () => {
    const review = createReview("MOCK-101", {
      analysis: true,
      scenarios: [
        createStoryScenario("MOCK-101", "approved"),
        { ...createStoryScenario("MOCK-101", "pending-review"), id: "MOCK-101-scenario-2" },
      ],
      testCases: true,
    });
    review.workflowTimestamps = { testCasesGeneratedAt: "2026-01-01T00:00:00.000Z" };
    const approvedReview = createReview("MOCK-102", {
      analysis: true,
      scenarios: [createStoryScenario("MOCK-102", "approved")],
      testCases: true,
    });
    approvedReview.workflowTimestamps = { testCasesGeneratedAt: "2026-01-02T00:00:00.000Z" };
    setupMockApi({ "MOCK-101": review, "MOCK-102": approvedReview });
    render(<App />);
    await openAssignedStories();

    const progress = screen.getByLabelText("MOCK-101 QA progress");
    expect(within(progress).getByText("Needs Clarification")).toBeTruthy();
    expect(within(progress).getByText("1 of 2 Approved")).toBeTruthy();
    expect(within(progress).getByText("Generated")).toBeTruthy();
    const fullyApproved = screen.getByLabelText("MOCK-102 QA progress");
    expect(within(fullyApproved).getByText("Approved")).toBeTruthy();
  });

  it("generates scenarios for multiple analyzed stories and keeps their results separate", async () => {
    const { calls } = setupMockApi({
      "MOCK-102": createReview("MOCK-102", { analysis: true }),
      "MOCK-103": createReview("MOCK-103", { analysis: true }),
    });
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-102", "MOCK-103"]);
    fireEvent.click(screen.getByRole("button", { name: "Generate Scenarios" }));

    await waitFor(() => expect(calls.filter((call) => call.method === "POST" && call.path.endsWith("/scenarios")).map((call) => call.path))
      .toEqual(["/stories/MOCK-102/scenarios", "/stories/MOCK-103/scenarios"]));
    fireEvent.click(screen.getByRole("button", { name: "Scenario Generation" }));

    expect(await screen.findByText("MOCK-102 Scenario")).toBeTruthy();
    expect(screen.getByText("MOCK-103 Scenario")).toBeTruthy();
    expect(screen.getAllByText(/MOCK-102 · Password reset/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/MOCK-103 · Update profile email/).length).toBeGreaterThan(0);
  });

  it("generates multiple test cases only from approved scenarios and preserves scenario links", async () => {
    const { calls, savedRecords } = setupMockApi({
      "MOCK-102": createReview("MOCK-102", { analysis: true, scenarios: [createStoryScenario("MOCK-102", "approved")] }),
      "MOCK-103": createReview("MOCK-103", { analysis: true, scenarios: [createStoryScenario("MOCK-103", "approved")] }),
    });
    render(<App />);
    await openAssignedStories();
    await waitFor(() => expect(calls.some((call) => call.path === "/dashboard")).toBe(true));
    calls.length = 0;
    selectStories(["MOCK-102", "MOCK-103"]);
    fireEvent.click(screen.getByRole("button", { name: "Generate Test Cases" }));

    await waitFor(() => expect(calls.filter((call) => call.method === "POST" && call.path.endsWith("/test-cases")).map((call) => call.path))
      .toEqual(["/stories/MOCK-102/test-cases", "/stories/MOCK-103/test-cases"]));
    expect(calls.some((call) => call.path === "/dashboard")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Test Case Generation" }));

    expect(await screen.findByText(/MOCK-102 Case/)).toBeTruthy();
    expect(screen.getByText(/MOCK-103 Case/)).toBeTruthy();
    for (const storyId of ["MOCK-102", "MOCK-103"]) {
      const caseRecord = savedRecords.get(storyId)?.[0];
      expect(caseRecord?.storyId).toBe(storyId);
      expect(caseRecord?.review.testCases[0]?.scenarioId).toBe(`${storyId}-scenario-1`);
    }
  });

  it("blocks scenarios and test cases when their prerequisites are missing", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-101"]);

    fireEvent.click(screen.getByRole("button", { name: "Generate Scenarios" }));
    expect(await screen.findByText(/Blocked · Please complete Requirement Analysis first/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Generate Test Cases" }));
    expect(await screen.findByText(/Blocked · Requirement Analysis is pending/)).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && /\/scenarios$/.test(call.path))).toBe(false);
    expect(calls.some((call) => call.method === "POST" && /\/test-cases$/.test(call.path))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Requirement Analysis" }));
    expect(await screen.findByText("No requirement analysis has been generated for this User Story yet. Please go to Assigned User Stories to generate it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Generate requirement analysis" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Scenario Generation" }));
    expect(await screen.findByText("Please complete Requirement Analysis first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Generate scenarios" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test Case Generation" }));
    expect(await screen.findByText("Requirement Analysis is pending. Please complete it before generating Test Cases.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Generate test cases" })).toBeNull();
  });

  it("restores selected story and analysis after a browser refresh", async () => {
    const { savedRecords } = setupMockApi({
      "MOCK-102": createReview("MOCK-102", { analysis: true }),
      "MOCK-103": createReview("MOCK-103", { analysis: true }),
    });
    window.history.replaceState(null, "", "/?page=analysis&story=MOCK-103");
    const firstRender = render(<App />);
    expect(await screen.findByText("Analysis for MOCK-103")).toBeTruthy();
    expect(screen.queryByText("Analysis for MOCK-102")).toBeNull();
    firstRender.unmount();
    render(<App />);

    expect(await screen.findByText("Analysis for MOCK-103")).toBeTruthy();
    expect(screen.queryByText("Analysis for MOCK-102")).toBeNull();
    expect(savedRecords.has("MOCK-103")).toBe(true);
  });

  it("supports Select All and Clear Selection", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    await openAssignedStories();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all assigned stories" }));
    expect(screen.getByText("3 selected")).toBeTruthy();
    for (const story of stories) {
      expect((screen.getByRole("checkbox", { name: `Select ${story.id}` }) as HTMLInputElement).checked).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "POST" && call.path.endsWith("/analysis")).map((call) => call.path))
      .toEqual(stories.map((story) => `/stories/${story.id}/analysis`)));
    await waitFor(() => expect(screen.getAllByText("Generated · v1")).toHaveLength(stories.length));

    fireEvent.click(screen.getByRole("button", { name: "Clear Selection" }));
    expect(screen.getByText("0 selected")).toBeTruthy();
    for (const story of stories) {
      expect((screen.getByRole("checkbox", { name: `Select ${story.id}` }) as HTMLInputElement).checked).toBe(false);
    }
  });

  it("keeps local AI configuration and Excel export available without enabling Azure submission", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-101"]);
    fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));
    await screen.findByText("Generated · v1");
    fireEvent.click(screen.getByRole("button", { name: "Requirement Analysis" }));
    await screen.findByText("Analysis for MOCK-101");
    fireEvent.click(screen.getByRole("button", { name: "Export current review to Excel" }));
    await waitFor(() => expect(exportQaReviewToExcel).toHaveBeenCalledWith(expect.objectContaining({
      userStory: expect.objectContaining({ id: "MOCK-101" }),
    })));

    fireEvent.click(screen.getByRole("button", { name: "AI Model Settings" }));
    expect(screen.getByText("AI provider configuration")).toBeTruthy();
    expect(screen.getByDisplayValue("qwen3:4b")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "AI Bug Assistant" }));
    fireEvent.change(screen.getByLabelText("Observed issue"), { target: { value: "The sign-in form shows an error." } });
    fireEvent.click(screen.getByRole("button", { name: "Prepare bug draft" }));
    const submitButton = await screen.findByRole("button", { name: "Submit to Azure DevOps" });
    expect(submitButton.hasAttribute("disabled")).toBe(true);
    expect(calls.some((call) => call.path === "/stories" && call.method === "GET")).toBe(true);
  });

  it("exports selected stories together without merging their saved review data", async () => {
    setupMockApi({
      "MOCK-101": createReview("MOCK-101", { analysis: true }),
      "MOCK-102": createReview("MOCK-102", { analysis: true }),
    });
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-101", "MOCK-102"]);
    fireEvent.click(screen.getByRole("button", { name: "Export Selected to Excel" }));

    await waitFor(() => expect(exportQaReviewsToExcel).toHaveBeenCalledWith([
      expect.objectContaining({
        story: expect.objectContaining({ id: "MOCK-101" }),
        review: expect.objectContaining({ userStory: expect.objectContaining({ id: "MOCK-101" }) }),
      }),
      expect.objectContaining({
        story: expect.objectContaining({ id: "MOCK-102" }),
        review: expect.objectContaining({ userStory: expect.objectContaining({ id: "MOCK-102" }) }),
      }),
    ]));
  });

  it("clears action notifications when navigating to another page or switching stories", async () => {
    setupMockApi();
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-101"]);
    fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));
    expect(await screen.findByText(/Requirement Analysis: 1 completed/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "AI Model Settings" }));
    expect(screen.queryByText(/Requirement Analysis: 1 completed/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Assigned User Stories" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear Selection" }));
    selectStories(["MOCK-102"]);
    fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));
    expect(await screen.findByText(/Requirement Analysis: 1 completed/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select MOCK-102" }));
    expect(screen.queryByText(/Requirement Analysis: 1 completed/)).toBeNull();
    expect(screen.queryByText(/Requirement Analysis: 1 completed/)).toBeNull();
  });

  it("automatically dismisses temporary success notifications after 6.5 seconds", async () => {
    setupMockApi();
    render(<App />);
    await openAssignedStories();
    vi.useFakeTimers();
    selectStories(["MOCK-101"]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Analyze Selected" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Requirement Analysis: 1 completed/)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500);
    });
    expect(screen.queryByText(/Requirement Analysis: 1 completed/)).toBeNull();
  });

  it("builds a factual sign-off draft and requires explicit QA approval before DOCX download", async () => {
    setupMockApi({
      "MOCK-101": createReview("MOCK-101", {
        analysis: true,
        scenarios: [createStoryScenario("MOCK-101", "approved")],
        testCases: true,
      }),
    });
    const createObjectURL = vi.fn(() => "blob:qa-sign-off");
    const revokeObjectURL = vi.fn();
    const OriginalURL = globalThis.URL;
    const URLWithBlobSupport = class extends OriginalURL {};
    Object.assign(URLWithBlobSupport, { createObjectURL, revokeObjectURL });
    vi.stubGlobal("URL", URLWithBlobSupport);
    const downloadClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);
    await openAssignedStories();
    selectStories(["MOCK-101"]);
    fireEvent.click(screen.getByRole("button", { name: "QA Sign-off" }));
    fireEvent.click(screen.getByRole("button", { name: "Prepare QA Sign-Off Draft" }));

    expect(await screen.findByDisplayValue(/MOCK-101-test-1/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve QA Sign-Off and Download DOCX" }));
    expect(await screen.findByText(/Complete these release fields/)).toBeTruthy();
    expect(createQaSignOffDocx).not.toHaveBeenCalled();

    for (const [label, value] of [
      ["Project Name", "QA Project"],
      ["Release Version", "2.0.0"],
      ["Release Type", "Minor"],
      ["Environment", "Staging"],
      ["Release Date (YYYY-MM-DD)", "2026-03-01"],
      ["Release Owner", "Owner"],
      ["QA Name", "QA Owner"],
    ]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }

    fireEvent.click(screen.getByRole("button", { name: "Approve QA Sign-Off and Download DOCX" }));
    expect(await screen.findByText(/QA approval recorded in the downloaded document/)).toBeTruthy();
    expect(createQaSignOffDocx).toHaveBeenCalledWith(expect.objectContaining({
      projectName: "QA Project",
      releaseVersion: "2.0.0",
      qaName: "QA Owner",
      qaStatus: "Approved",
      stories: [expect.objectContaining({ id: "MOCK-101" })],
      sampleCases: [expect.stringContaining("MOCK-101-test-1")],
      testAssetsSummary: expect.stringContaining("Generated test cases are not evidence of execution."),
    }));
    expect(vi.mocked(createQaSignOffDocx).mock.calls[0]?.[0].sampleCases[0]).toContain("Not Run");
    expect(downloadClick).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:qa-sign-off");
    expect(screen.getAllByText("Pending", { selector: "td" })).toHaveLength(2);
  });

  it("saves and tests a dynamically selected cloud provider without rendering its API key", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "AI Model Settings" }));
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-test-model" } });
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://api.example.test/v1" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "ui-secret-key" } });
    fireEvent.click(screen.getByLabelText(/I am authorized to send company requirements/));
    fireEvent.click(screen.getByRole("button", { name: "Save Configuration" }));

    await screen.findByText(/AI provider configuration saved/);
    const saveCall = calls.find((call) => call.path === "/ai/providers/openai" && call.method === "PUT");
    expect(saveCall?.body).toMatchObject({
      provider: "openai",
      model: "gpt-test-model",
      apiKey: "ui-secret-key",
      cloudDataAuthorized: true,
    });
    expect(screen.queryByText("ui-secret-key")).toBeNull();
    expect((screen.getByLabelText("API Key") as HTMLInputElement).type).toBe("password");

    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connection verified");
    expect(calls.some((call) => call.path === "/ai/providers/test" && call.method === "POST")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Set as Default" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/ai/providers/openai/default" && call.method === "POST")).toBe(true));
    expect(screen.getByText(/Configured: openai · gpt-test-model/)).toBeTruthy();
  });

  it("shows a clear provider connection failure and keeps the key masked", async () => {
    const { calls } = setupMockApi({}, {
      providerTestError: "OpenAI usage quota was reached.",
      providerTestErrorCode: "insufficient_quota",
      providerUpstreamStatus: 429,
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "AI Model Settings" }));
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-4o-mini" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "invalid-test-key" } });
    fireEvent.click(screen.getByLabelText(/I am authorized to send company requirements/));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Insufficient AI usage quota (HTTP 429): OpenAI usage quota was reached.",
    );
    expect(screen.getByRole("status").textContent).toContain("Connection failed");
    expect(screen.queryByText("invalid-test-key")).toBeNull();
    expect(calls.some((call) => call.path === "/ai/providers/test" && call.method === "POST")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error message" }));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Assigned User Stories" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains a network failure during provider connection testing", async () => {
    setupMockApi({}, { providerTestNetworkFailure: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "AI Model Settings" }));
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-4o-mini" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "temporary-key" } });
    fireEvent.click(screen.getByLabelText(/I am authorized to send company requirements/));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Could not reach the API. Check that the backend is running and CORS allows this frontend.",
    );
    expect(screen.getByRole("status").textContent).toContain("Connection failed");
  });

  it("shows a structured DNS diagnostic and keeps the selected OpenAI provider active", async () => {
    setupMockApi({}, {
      providerTestError: "DNS could not resolve the OpenAI endpoint. Check the base URL and DNS/network access.",
      providerTestErrorCode: "dns_error",
      providerResponseStatus: 502,
      providerDiagnosticCode: "ENOTFOUND",
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "AI Model Settings" }));
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-4.1-mini" } });
    fireEvent.click(screen.getByLabelText(/I am authorized to send company requirements/));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "AI provider DNS lookup failed (HTTP 502 · ENOTFOUND): DNS could not resolve the OpenAI endpoint.",
    );
    expect((screen.getByLabelText("Provider") as HTMLSelectElement).value).toBe("openai");
  });

  it("saves Azure settings without connecting and exposes explicit test and disconnect actions", async () => {
    const { calls } = setupMockApi();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Azure DevOps Configuration" }));
    fireEvent.change(screen.getByLabelText("Organization URL"), { target: { value: "https://dev.azure.com/org" } });
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "Project" } });
    fireEvent.change(screen.getByLabelText("Assigned QA user identity"), { target: { value: "qa@example.test" } });
    fireEvent.change(screen.getByLabelText("Personal Access Token"), { target: { value: "pat-not-rendered" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Configuration" }));
    await screen.findByText(/Azure DevOps configuration saved securely/);
    expect(screen.getByText("Not Connected")).toBeTruthy();
    expect(calls.some((call) => call.path === "/azure-devops/config" && call.method === "PUT" && call.body?.pat === "pat-not-rendered")).toBe(true);
    expect(screen.queryByText("pat-not-rendered")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText(/Azure DevOps access was validated/);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });
});
