import { randomUUID } from "node:crypto";
import { Router, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type {
  ApplicationSettings,
  AiProviderKind,
  AiProviderProfile,
  BugReportDraft,
  QaReview,
  ReleaseQaReport,
  TestCase,
  TestScenario,
  UserStory,
} from "@ai-qa-assistant/shared";
import {
  analyzeStory,
  generateStoryScenarios,
  generateStoryTestCases,
  prepareBugReport,
  prepareReleaseReport,
  reviewStoryTestCases,
} from "./modules/ai-workflows/index.js";
import { AzureDevOpsNotConnectedError } from "./modules/azure-devops/mock-service.js";
import { AzureDevOpsError } from "./modules/azure-devops/azure-devops-service.js";
import { generateQaReview } from "./modules/qa-review/index.js";
import { OllamaError } from "./modules/qa-review/ollama-client.js";
import { AiProviderError } from "./modules/ai-providers/provider-service.js";
import { CredentialVault } from "./security/credential-vault.js";
import type { AppServices } from "./services.js";

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const reviewStatus = z.enum(["draft", "in-review", "approved", "rejected"]);
const storyInputSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  acceptanceCriteria: z.array(z.string()),
});
const settingsInputSchema = z.object({
  azureDevOps: z.object({
    organizationUrl: z.string(),
    project: z.string(),
    qaUserIdentity: z.string(),
  }),
  user: z.object({
    displayName: z.string(),
    email: z.string().email().or(z.literal("")),
  }),
});
const providerKinds = ["ollama", "openai", "anthropic", "openai-compatible"] as const satisfies readonly AiProviderKind[];
const providerInputSchema = z.object({
  provider: z.enum(providerKinds),
  model: z.string().trim().min(1).max(200),
  baseUrl: z.string().max(2048).default(""),
  apiKey: z.string().max(4096).optional(),
  cloudDataAuthorized: z.boolean().default(false),
});
const azureConfigurationSchema = z.object({
  organizationUrl: z.string().max(2048),
  project: z.string().max(200),
  qaUserIdentity: z.string().max(320),
  pat: z.string().max(4096).optional(),
});
const scenarioInputSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string().min(1),
    description: z.string().min(1),
    category: z.enum([
      "positive",
      "negative",
      "boundary",
      "edge",
      "validation",
      "integration",
      "business-rule",
      "regression",
    ]),
    requiresClarification: z.boolean(),
    requirementReference: z.string().nullable().optional(),
    priority: z.enum(["low", "medium", "high", "critical"]).nullable().optional(),
    expectedOutcome: z.string().optional(),
    clarificationNote: z.string().optional(),
    approvalStatus: z.enum(["draft", "pending-review", "approved", "rejected"]).optional(),
  }),
).refine((scenarios) => new Set(scenarios.map((scenario) => scenario.id)).size === scenarios.length, {
  message: "Scenario IDs must be unique.",
});
const scenarioDraftSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().min(1).max(5000),
  category: z.enum([
    "positive",
    "negative",
    "boundary",
    "edge",
    "validation",
    "integration",
    "business-rule",
    "regression",
  ]),
  requiresClarification: z.boolean().default(false),
  requirementReference: z.string().trim().max(500).nullable().optional(),
  clarificationNote: z.string().trim().max(2000).optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).nullable().optional(),
  expectedOutcome: z.string().trim().max(5000).optional(),
});
const testCaseInputSchema = z.array(
  z.object({
    id: z.string(),
    scenarioId: z.string(),
    title: z.string().min(1),
    steps: z.array(z.string().min(1)).min(1),
    expectedResult: z.string().min(1),
    category: z.enum([
      "positive",
      "negative",
      "boundary",
      "edge",
      "validation",
      "integration",
      "business-rule",
      "regression",
    ]),
    status: reviewStatus,
    preconditions: z.array(z.string()).optional(),
    testData: z.array(z.string()).optional(),
    priority: z.enum(["low", "medium", "high", "critical"]).nullable().optional(),
    requirementReference: z.string().nullable().optional(),
  }),
);
const bugUpdateSchema = z.object({
  storyId: z.string().nullable(),
  title: z.string().min(1),
  description: z.string().min(1),
  preconditions: z.string().nullable(),
  steps: z.array(z.string()),
  expectedResult: z.string().nullable(),
  actualResult: z.string().nullable(),
  environment: z.string().nullable(),
  severity: z.enum(["low", "medium", "high", "critical"]).nullable(),
  priority: z.enum(["low", "medium", "high", "critical"]).nullable(),
  missingInformation: z.array(z.string()),
  followUpQuestions: z.array(z.string()),
});
const releaseUpdateSchema = z.object({
  releaseName: z.string().min(1),
  title: z.string().min(1),
  overview: z.string(),
  scope: z.string(),
  storySummary: z.string(),
  testingSummary: z.string(),
  defectsSummary: z.string(),
  validationSummary: z.string(),
  knownIssues: z.array(z.string()),
  qaSignOff: z.string(),
});
const decisionSchema = z.object({ decision: z.enum(["approved", "rejected"]) });
const scenarioDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  scenarioId: z.string().optional(),
});
const scenarioDeletionSchema = z.object({
  scenarioIds: z.array(z.string().min(1)).min(1).max(100),
  removeLinkedTestCases: z.boolean().default(false),
}).refine((value) => new Set(value.scenarioIds).size === value.scenarioIds.length, {
  message: "Scenario IDs must be unique.",
});
const requirementGapSchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  description: z.string(),
  severity: z.enum(["low", "medium", "high"]),
  clarificationQuestion: z.string(),
});
const analysisInputSchema = z.object({
  summary: z.string(),
  gaps: z.array(requirementGapSchema),
  businessRules: z.array(z.string()),
  dependencies: z.array(z.string()),
  validations: z.array(z.string()),
  missingRequirements: z.array(z.string()),
  ambiguities: z.array(z.string()),
  questions: z.array(z.string()),
  risks: z.array(z.string()),
  recommendations: z.array(z.string()),
});

function baseReview(story: UserStory, current?: QaReview): QaReview {
  return (
    current ?? {
      userStory: story,
      gaps: [],
      scenarios: [],
      testCases: [],
      status: "draft",
    }
  );
}

function hasChanged<T>(first: T, second: T): boolean {
  return JSON.stringify(first) !== JSON.stringify(second);
}

function scenarioContent(
  scenario: Pick<
    TestScenario,
    "title" | "description" | "category" | "requiresClarification" |
    "requirementReference" | "priority" | "expectedOutcome" | "clarificationNote"
  >,
) {
  return {
    title: scenario.title,
    description: scenario.description,
    category: scenario.category,
    requiresClarification: scenario.requiresClarification,
    requirementReference: scenario.requirementReference?.trim() || null,
    priority: scenario.priority ?? null,
    expectedOutcome: scenario.expectedOutcome?.trim() || "",
    clarificationNote: scenario.clarificationNote?.trim() || "",
  };
}

function getRouteParam(request: Request, key: string): string {
  const value = request.params[key];
  if (typeof value !== "string") {
    throw new ApiError(`Missing route parameter: ${key}.`, 400);
  }
  return value;
}

function findStoryOrThrow(services: AppServices, id: string): NonNullable<ReturnType<AppServices["store"]["getStory"]>> {
  const story = services.store.getStory(id);
  if (!story) {
    throw new ApiError("User story was not found in the local workspace.", 404);
  }
  return story;
}

function assertLatestReview(services: AppServices, storyId: string, reviewId: string, action: string): void {
  if (services.store.getLatestReview(storyId)?.id !== reviewId) {
    throw new ApiError(`This review changed. Refresh the User Story before ${action}.`, 409);
  }
}

function getStatus(error: unknown): number {
  if (error instanceof ApiError) {
    return error.status;
  }
  if (error instanceof AzureDevOpsNotConnectedError) {
    return 409;
  }
  if (error instanceof OllamaError) {
    return error.code === "timeout" ? 504 : 502;
  }
  if (error instanceof AiProviderError) {
    if (error.upstreamStatus !== undefined) return error.upstreamStatus;
    if (error.code === "timeout") return 504;
    if (error.code === "connection_refused") return 503;
    if (error.code === "configuration" || error.code === "invalid_model") return 400;
    return 502;
  }
  if (error instanceof AzureDevOpsError) return error.status;
  if (error instanceof Error && error.message.startsWith("Credential encryption is not configured")) return 503;
  if (error instanceof Error && error.message.startsWith("QA_CREDENTIAL_ENCRYPTION_KEY")) return 503;
  return 500;
}

function sendFailure(response: Response, error: unknown): void {
  const status = getStatus(error);
  const message =
    error instanceof AiProviderError && error.upstreamStatus !== undefined
      ? error.message
      : error instanceof Error && status !== 500
      ? error.message
      : "The request could not be completed.";
  if (status === 500) {
    console.error("API request failed:", error);
  }
  response.status(status).json({
    error: message,
    code: error instanceof OllamaError || error instanceof AiProviderError ? error.code : "request_failed",
    ...(error instanceof AiProviderError && error.upstreamStatus !== undefined
      ? {
        upstreamStatus: error.upstreamStatus,
        retryable: error.retryable,
        provider: error.provider,
        ...(error.diagnosticCode ? { diagnosticCode: error.diagnosticCode } : {}),
      }
      : error instanceof AiProviderError
        ? {
          ...(error.provider ? { provider: error.provider } : {}),
          ...(error.diagnosticCode ? { diagnosticCode: error.diagnosticCode } : {}),
        }
      : {}),
  });
}

function asyncRoute(handler: RequestHandler): RequestHandler {
  return (request, response, next) => {
    Promise.resolve()
      .then(() => handler(request, response, next))
      .catch((error: unknown) => sendFailure(response, error));
  };
}

async function buildStoryReview(
  services: AppServices,
  operation: "analysis" | "scenarios" | "test-cases" | "test-case-review",
  storyId: string,
  options?: { confirmReplace?: boolean },
): Promise<ReturnType<AppServices["store"]["saveReview"]>> {
  const provider = services.aiProviders.createClient();
  const story = findStoryOrThrow(services, storyId);
  const previous = services.store.getLatestReview(storyId);
  let review = baseReview(story, previous?.review);

  if (operation === "analysis") {
    const analysis = await analyzeStory(story, provider);
    const analysisChanged = Boolean(review.analysis) && (
      hasChanged(review.analysis, analysis) ||
      hasChanged(
        {
          id: review.userStory.id,
          title: review.userStory.title,
          description: review.userStory.description,
          acceptanceCriteria: review.userStory.acceptanceCriteria,
        },
        {
          id: story.id,
          title: story.title,
          description: story.description,
          acceptanceCriteria: story.acceptanceCriteria,
        },
      )
    );
    const scenarios = analysisChanged
      ? review.scenarios.map((scenario) => ({ ...scenario, approvalStatus: "pending-review" as const }))
      : review.scenarios;
    review = {
      ...review,
      userStory: story,
      analysis,
      gaps: analysis.gaps,
      scenarios,
      findings: [],
      status: "draft",
      analysisChangedSinceScenarios: analysisChanged
        ? scenarios.length > 0
        : review.analysisChangedSinceScenarios,
      testCasesStale: review.testCasesStale || (analysisChanged && review.testCases.length > 0),
      workflowTimestamps: {
        ...review.workflowTimestamps,
        analysisGeneratedAt: new Date().toISOString(),
        testCaseReviewedAt: undefined,
      },
    };
  } else if (operation === "scenarios") {
    if (!review.analysis) {
      throw new ApiError("Please complete Requirement Analysis first.", 409);
    }
    if (
      (review.scenarios.length > 0 || review.testCases.length > 0) &&
      options?.confirmReplace !== true
    ) {
      throw new ApiError(
        "Existing scenarios or test cases are saved. Confirm that you want to replace the current set; earlier review versions remain in history.",
        409,
      );
    }
    const scenarios = await generateStoryScenarios(story, review.analysis, provider);
    review = {
      ...review,
      scenarios: scenarios.map((scenario) => ({ ...scenario, approvalStatus: "pending-review" })),
      testCases: [],
      findings: [],
      status: "draft",
      analysisChangedSinceScenarios: false,
      testCasesStale: false,
      workflowTimestamps: {
        ...review.workflowTimestamps,
        scenariosGeneratedAt: new Date().toISOString(),
        testCasesGeneratedAt: undefined,
        testCaseReviewedAt: undefined,
      },
    };
  } else if (operation === "test-cases") {
    if (!review.analysis) {
      throw new ApiError("Requirement Analysis is pending. Please complete it before generating Test Cases.", 409);
    }
    if (review.scenarios.length === 0) {
      throw new ApiError("Please review and approve at least one scenario before generating Test Cases.", 409);
    }
    const approvedScenarios = review.scenarios.filter((scenario) =>
      scenario.approvalStatus === "approved" && !scenario.requiresClarification,
    );
    if (approvedScenarios.length === 0) {
      throw new ApiError("Please review and approve at least one scenario before generating Test Cases.", 409);
    }
    review = {
      ...review,
      testCases: await generateStoryTestCases(story, approvedScenarios, provider),
      findings: [],
      status: "draft",
      testCasesStale: false,
      workflowTimestamps: {
        ...review.workflowTimestamps,
        testCasesGeneratedAt: new Date().toISOString(),
        testCaseReviewedAt: undefined,
      },
    };
  } else {
    if (review.testCases.length === 0) {
      throw new ApiError("Generate test cases before running an AI test-case review.", 409);
    }
    const testCaseReview = await reviewStoryTestCases(story, review.testCases, provider);
    review = {
      ...review,
      findings: testCaseReview.findings,
      status: "in-review",
      workflowTimestamps: {
        ...review.workflowTimestamps,
        testCaseReviewedAt: new Date().toISOString(),
      },
    };
  }

  return services.store.saveReview(review);
}

export function createApiRouter(getServices: () => AppServices): Router {
  const router = Router();

  router.get(
    "/dashboard",
    asyncRoute((_request, response) => {
      const services = getServices();
      const azureStatus = services.azureDevOps.getStatus();
      response.json({
        metrics: services.store.getDashboardMetrics(),
        source: azureStatus.source === "AZURE_DEVOPS" && azureStatus.permissions?.readStories
          ? "Local records and live Azure DevOps assigned stories"
          : "Local records and MOCK assigned stories",
        azureDevOps: {
          connectionState: azureStatus.connectionState,
          liveExecutionDataAvailable: azureStatus.permissions?.testPlans === true,
          message: azureStatus.connectionState !== "Connected"
            ? "Execution and live defect statistics are unavailable while disconnected."
            : azureStatus.permissions?.testPlans
              ? "Azure Test Plans access has been validated."
              : "Azure DevOps is connected, but Test Plans permission is not available.",
        },
      });
    }),
  );

  router.get(
    "/stories",
    asyncRoute(async (request, response) => {
      const services = getServices();
      const items = await services.azureDevOps.listAssignedStories(
        typeof request.query.search === "string" ? request.query.search : "",
      );
      const status = services.azureDevOps.getStatus();
      response.json({
        items,
        source: items.some((story) => story.source === "azure-devops") ? "AZURE_DEVOPS" : "MOCK",
        connectionState: status.connectionState,
        lastSyncedAt: services.azureDevOps.getLastSyncAt(),
      });
    }),
  );

  router.post(
    "/stories/sync",
    asyncRoute(async (_request, response) => {
      const result = await getServices().azureDevOps.syncAssignedStories();
      response.json({
        ...result,
        source: result.source === "mock" ? "mock" : "azure-devops",
      });
    }),
  );

  router.get(
    "/stories/:id",
    asyncRoute((request, response) => {
      response.json(findStoryOrThrow(getServices(), getRouteParam(request, "id")));
    }),
  );

  router.get(
    "/stories/:id/reviews",
    asyncRoute((request, response) => {
      const services = getServices();
      const storyId = getRouteParam(request, "id");
      findStoryOrThrow(services, storyId);
      response.json(services.store.listReviews(storyId));
    }),
  );

  router.post(
    "/stories/:id/analysis",
    asyncRoute(async (request, response) => {
      response.json(await buildStoryReview(getServices(), "analysis", getRouteParam(request, "id")));
    }),
  );

  router.post(
    "/stories/:id/scenarios",
    asyncRoute(async (request, response) => {
      const options = z.object({ confirmReplace: z.boolean().optional() }).safeParse(request.body ?? {});
      if (!options.success) throw new ApiError("Scenario generation options are invalid.", 400);
      response.json(await buildStoryReview(
        getServices(),
        "scenarios",
        getRouteParam(request, "id"),
        options.data,
      ));
    }),
  );

  router.post(
    "/stories/:id/test-cases",
    asyncRoute(async (request, response) => {
      response.json(await buildStoryReview(getServices(), "test-cases", getRouteParam(request, "id")));
    }),
  );

  router.post(
    "/stories/:id/test-case-review",
    asyncRoute(async (request, response) => {
      response.json(await buildStoryReview(getServices(), "test-case-review", getRouteParam(request, "id")));
    }),
  );

  router.post(
    "/qa-review",
    asyncRoute(async (request, response) => {
      const input = storyInputSchema.safeParse(request.body);
      if (!input.success) {
        throw new ApiError("A valid user story is required.", 400);
      }
      const review = await generateQaReview(input.data, getServices().aiProviders.createClient());
      const saved = getServices().store.saveReview(review);
      response.json(saved.review);
    }),
  );

  router.post(
    "/bulk/:operation",
    asyncRoute(async (request, response) => {
      const operation = getRouteParam(request, "operation");
      if (!["analysis", "scenarios", "test-cases"].includes(operation)) {
        throw new ApiError("Unsupported bulk generation operation.", 400);
      }
      const body = z.object({
        storyIds: z.array(z.string().min(1)).min(1).max(20),
        confirmReplace: z.boolean().optional(),
      }).safeParse(request.body);
      if (!body.success || new Set(body.data.storyIds).size !== body.data.storyIds.length) {
        throw new ApiError("Provide 1 to 20 unique user story IDs.", 400);
      }

      const results: Array<{ storyId: string; success: boolean; version?: number; error?: string }> = [];
      for (const storyId of body.data.storyIds) {
        try {
          const record = await buildStoryReview(
            getServices(),
            operation as "analysis" | "scenarios" | "test-cases",
            storyId,
            { confirmReplace: body.data.confirmReplace },
          );
          results.push({ storyId, success: true, version: record.version });
        } catch (error) {
          results.push({
            storyId,
            success: false,
            error: error instanceof Error ? error.message : "Generation failed.",
          });
        }
      }
      response.json({
        results,
        completed: results.filter((result) => result.success).length,
        failed: results.filter((result) => !result.success).length,
      });
    }),
  );

  router.put(
    "/reviews/:id/analysis",
    asyncRoute((request, response) => {
      const services = getServices();
      const record = services.store.getReview(getRouteParam(request, "id"));
      if (!record) {
        throw new ApiError("Review was not found.", 404);
      }
      assertLatestReview(services, record.storyId, record.id, "saving Requirement Analysis");
      const parsed = analysisInputSchema.safeParse(request.body.analysis);
      if (!parsed.success) {
        throw new ApiError("Requirement analysis edits do not match the expected structure.", 400);
      }
      const analysisChanged = hasChanged(record.review.analysis, parsed.data);
      const scenarios = analysisChanged
        ? record.review.scenarios.map((scenario) => ({ ...scenario, approvalStatus: "pending-review" as const }))
        : record.review.scenarios;
      response.json(
        services.store.saveReview({
          ...record.review,
          analysis: parsed.data,
          gaps: parsed.data.gaps,
          scenarios,
          findings: [],
          status: "draft",
          analysisChangedSinceScenarios: analysisChanged
            ? scenarios.length > 0
            : record.review.analysisChangedSinceScenarios,
          testCasesStale: record.review.testCasesStale ||
            (analysisChanged && record.review.testCases.length > 0),
          workflowTimestamps: {
            ...record.review.workflowTimestamps,
            testCaseReviewedAt: undefined,
          },
        }),
      );
    }),
  );

  router.put(
    "/reviews/:id/scenarios",
    asyncRoute((request, response) => {
      const services = getServices();
      const record = services.store.getReview(getRouteParam(request, "id"));
      if (!record) {
        throw new ApiError("Review was not found.", 404);
      }
      assertLatestReview(services, record.storyId, record.id, "saving scenarios");
      const parsed = scenarioInputSchema.safeParse(request.body.scenarios);
      if (!parsed.success) {
        throw new ApiError("Scenario edits do not match the expected structure.", 400);
      }
      const existingById = new Map(record.review.scenarios.map((scenario) => [scenario.id, scenario]));
      if (
        parsed.data.length !== record.review.scenarios.length ||
        parsed.data.some((scenario) => !existingById.has(scenario.id))
      ) {
        throw new ApiError("Use the individual add or delete actions to change the scenario list.", 409);
      }
      let scenariosChanged = false;
      const scenarios: TestScenario[] = parsed.data.map((scenario) => {
        const existing = existingById.get(scenario.id);
        if (!existing) throw new ApiError("Scenario was not found in this User Story.", 404);
        const changed = hasChanged(scenarioContent(existing), scenarioContent(scenario));
        scenariosChanged ||= changed;
        return {
          ...scenario,
          approvalStatus: changed
            ? "pending-review"
            : existing.approvalStatus ?? "pending-review",
        };
      });
      response.json(
        services.store.saveReview({
          ...record.review,
          scenarios,
          findings: [],
          status: "draft",
          testCasesStale: record.review.testCasesStale ||
            (scenariosChanged && record.review.testCases.length > 0),
          workflowTimestamps: {
            ...record.review.workflowTimestamps,
            testCaseReviewedAt: undefined,
          },
        }),
      );
    }),
  );

  router.post(
    "/reviews/:id/scenarios",
    asyncRoute((request, response) => {
      const services = getServices();
      const record = services.store.getReview(getRouteParam(request, "id"));
      if (!record) throw new ApiError("Review was not found.", 404);
      if (!record.review.analysis) {
        throw new ApiError("Please complete Requirement Analysis first.", 409);
      }
      assertLatestReview(services, record.storyId, record.id, "adding a scenario");
      const parsed = scenarioDraftSchema.safeParse(request.body);
      if (!parsed.success) throw new ApiError("Scenario fields are invalid.", 400);
      if (
        parsed.data.requiresClarification &&
        !parsed.data.requirementReference?.trim() &&
        !parsed.data.clarificationNote?.trim()
      ) {
        throw new ApiError("Provide the requirement or clarification details before saving a scenario that needs clarification.", 400);
      }
      const scenario: TestScenario = {
        id: `scenario-${randomUUID()}`,
        ...parsed.data,
        approvalStatus: "pending-review",
      };
      response.status(201).json(
        services.store.saveReview({
          ...record.review,
          scenarios: [...record.review.scenarios, scenario],
          status: "draft",
          testCasesStale: record.review.testCasesStale ||
            record.review.testCases.length > 0,
        }),
      );
    }),
  );

  router.put(
    "/reviews/:id/scenarios/:scenarioId",
    asyncRoute((request, response) => {
      const services = getServices();
      const reviewId = getRouteParam(request, "id");
      const scenarioId = getRouteParam(request, "scenarioId");
      const record = services.store.getReview(reviewId);
      if (!record) throw new ApiError("Review was not found.", 404);
      assertLatestReview(services, record.storyId, record.id, "editing a scenario");
      const parsed = scenarioDraftSchema.safeParse(request.body);
      if (!parsed.success) throw new ApiError("Scenario fields are invalid.", 400);
      if (
        parsed.data.requiresClarification &&
        !parsed.data.requirementReference?.trim() &&
        !parsed.data.clarificationNote?.trim()
      ) {
        throw new ApiError("Provide the requirement or clarification details before saving a scenario that needs clarification.", 400);
      }
      const existing = record.review.scenarios.find((scenario) => scenario.id === scenarioId);
      if (!existing) throw new ApiError("Scenario was not found in this User Story.", 404);
      const changed = hasChanged(scenarioContent(existing), scenarioContent(parsed.data));
      if (!changed) {
        response.json(record);
        return;
      }
      const scenarios = record.review.scenarios.map((scenario) =>
        scenario.id === scenarioId
          ? { ...scenario, ...parsed.data, id: scenarioId, approvalStatus: "pending-review" as const }
          : scenario,
      );
      response.json(
        services.store.saveReview({
          ...record.review,
          scenarios,
          status: "draft",
          testCasesStale: record.review.testCasesStale ||
            record.review.testCases.length > 0,
          workflowTimestamps: {
            ...record.review.workflowTimestamps,
            testCaseReviewedAt: undefined,
          },
        }),
      );
    }),
  );

  router.delete(
    "/reviews/:id/scenarios",
    asyncRoute((request, response) => {
      const services = getServices();
      const record = services.store.getReview(getRouteParam(request, "id"));
      if (!record) throw new ApiError("Review was not found.", 404);
      assertLatestReview(services, record.storyId, record.id, "deleting scenarios");
      const parsed = scenarioDeletionSchema.safeParse(request.body);
      if (!parsed.success) throw new ApiError("Choose one or more valid scenarios to delete.", 400);
      const scenarioIds = new Set(parsed.data.scenarioIds);
      if ([...scenarioIds].some((id) => !record.review.scenarios.some((scenario) => scenario.id === id))) {
        throw new ApiError("A selected scenario was not found in this User Story.", 404);
      }
      const linkedTestCases = record.review.testCases.filter((testCase) => scenarioIds.has(testCase.scenarioId));
      if (linkedTestCases.length > 0 && !parsed.data.removeLinkedTestCases) {
        throw new ApiError(
          `${linkedTestCases.length} linked test case(s) depend on the selected scenario(s). Confirm deletion to remove those cases too; previous versions remain in review history.`,
          409,
        );
      }
      response.json(
        services.store.saveReview({
          ...record.review,
          scenarios: record.review.scenarios.filter((scenario) => !scenarioIds.has(scenario.id)),
          testCases: parsed.data.removeLinkedTestCases
            ? record.review.testCases.filter((testCase) => !scenarioIds.has(testCase.scenarioId))
            : record.review.testCases,
          status: "draft",
          testCasesStale: record.review.testCasesStale || linkedTestCases.length > 0,
          workflowTimestamps: {
            ...record.review.workflowTimestamps,
            testCaseReviewedAt: undefined,
          },
        }),
      );
    }),
  );

  router.put(
    "/reviews/:id/test-cases",
    asyncRoute((request, response) => {
      const services = getServices();
      const record = services.store.getReview(getRouteParam(request, "id"));
      if (!record) {
        throw new ApiError("Review was not found.", 404);
      }
      assertLatestReview(services, record.storyId, record.id, "saving Test Cases");
      const parsed = testCaseInputSchema.safeParse(request.body.testCases);
      if (!parsed.success) {
        throw new ApiError("Test-case edits do not match the expected structure.", 400);
      }
      const scenarioIds = new Set(record.review.scenarios.map((scenario) => scenario.id));
      if (parsed.data.some((testCase) => {
        const scenario = record.review.scenarios.find((item) => item.id === testCase.scenarioId);
        return !scenarioIds.has(testCase.scenarioId) ||
          !scenario ||
          scenario.approvalStatus !== "approved" ||
          scenario.requiresClarification;
      })) {
        throw new ApiError("Every Test Case must reference an approved, clarification-free scenario in this User Story.", 400);
      }
      response.json(
        services.store.saveReview({
          ...record.review,
          testCases: parsed.data as TestCase[],
          findings: [],
          status: "draft",
          workflowTimestamps: {
            ...record.review.workflowTimestamps,
            testCaseReviewedAt: undefined,
          },
        }),
      );
    }),
  );

  router.post(
    "/reviews/:id/scenarios/decision",
    asyncRoute((request, response) => {
      const services = getServices();
      const record = services.store.getReview(getRouteParam(request, "id"));
      const decision = scenarioDecisionSchema.safeParse(request.body);
      if (!record) {
        throw new ApiError("Review was not found.", 404);
      }
      if (!decision.success) {
        throw new ApiError("Choose approved or rejected.", 400);
      }
      assertLatestReview(services, record.storyId, record.id, "updating scenario approval");
      if (
        decision.data.scenarioId &&
        !record.review.scenarios.some((scenario) => scenario.id === decision.data.scenarioId)
      ) {
        throw new ApiError("Scenario was not found in this review.", 404);
      }
      if (
        decision.data.decision === "approved" &&
        record.review.scenarios.some((scenario) =>
          (!decision.data.scenarioId || scenario.id === decision.data.scenarioId) &&
          scenario.requiresClarification,
        )
      ) {
        if (decision.data.scenarioId) {
          throw new ApiError("Resolve the requirement clarification before approving this scenario.", 409);
        }
      }
      const scenarios = record.review.scenarios.map((scenario) => {
        const selected = !decision.data.scenarioId || scenario.id === decision.data.scenarioId;
        if (!selected || (decision.data.decision === "approved" && scenario.requiresClarification)) {
          return scenario;
        }
        return { ...scenario, approvalStatus: decision.data.decision };
      });
      const approvalChanged = record.review.scenarios.some((scenario, index) =>
        scenario.approvalStatus !== scenarios[index]?.approvalStatus,
      );
      const allApproved = scenarios.length > 0 && scenarios.every((scenario) =>
        scenario.approvalStatus === "approved" && !scenario.requiresClarification,
      );
      response.json(
        services.store.saveReview({
          ...record.review,
          scenarios,
          status: "draft",
          analysisChangedSinceScenarios: allApproved
            ? false
            : record.review.analysisChangedSinceScenarios,
          testCasesStale: record.review.testCasesStale ||
            (approvalChanged && record.review.testCases.length > 0),
          workflowTimestamps: {
            ...record.review.workflowTimestamps,
            testCaseReviewedAt: approvalChanged
              ? undefined
              : record.review.workflowTimestamps?.testCaseReviewedAt,
          },
        }),
      );
    }),
  );

  router.post(
    "/reviews/:id/decision",
    asyncRoute((request, response) => {
      const decision = decisionSchema.safeParse(request.body);
      if (!decision.success) {
        throw new ApiError("Choose approved or rejected.", 400);
      }
      const record = getServices().store.setReviewStatus(
        getRouteParam(request, "id"),
        decision.data.decision,
      );
      if (!record) {
        throw new ApiError("Review was not found.", 404);
      }
      response.json(record);
    }),
  );

  router.get(
    "/settings",
    asyncRoute((_request, response) => {
      response.json(getServices().store.getSettings());
    }),
  );

  router.put(
    "/settings",
    asyncRoute((request, response) => {
      const parsed = settingsInputSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ApiError("Settings are invalid.", 400);
      }
      const settings: ApplicationSettings = {
        azureDevOps: {
          ...parsed.data.azureDevOps,
          connectionState: "not-connected",
          dataSource: "mock",
        },
        user: parsed.data.user,
      };
      response.json(getServices().store.saveSettings(settings));
    }),
  );

  router.get(
    "/ai/providers",
    asyncRoute((_request, response) => {
      response.json(getServices().store.getAiProviderSettings());
    }),
  );

  router.post(
    "/ai/providers/test",
    asyncRoute(async (request, response) => {
      const parsed = providerInputSchema.safeParse(request.body);
      if (!parsed.success) throw new ApiError("AI provider configuration is invalid.", 400);
      const profile: AiProviderProfile = {
        id: parsed.data.provider,
        provider: parsed.data.provider,
        model: parsed.data.model,
        baseUrl: parsed.data.baseUrl,
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: Boolean(parsed.data.apiKey),
        cloudDataAuthorized: parsed.data.cloudDataAuthorized,
        lastTestedAt: null,
      };
      const existing = getServices().store.getSecret(`ai:${profile.id}`);
      const newEncryptedKey = parsed.data.apiKey?.trim()
        ? new CredentialVault().encrypt(parsed.data.apiKey.trim())
        : undefined;
      const encryptedKey = newEncryptedKey ?? existing;
      const apiKey = encryptedKey ? new CredentialVault().decrypt(encryptedKey) : null;
      const services = getServices();
      const previous = services.store.getAiProviderProfile(profile.id);
      let models: string[];
      try {
        models = await services.aiProviders.testConnection(profile, apiKey);
      } catch (error) {
        if (previous) {
          services.store.saveAiProviderProfile({
            ...previous,
            connectionState: "error",
            lastTestedAt: new Date().toISOString(),
          });
        }
        throw error;
      }
      services.store.saveAiProviderProfile({
        ...profile,
        isDefault: previous?.isDefault ?? false,
        connectionState: "connected",
        lastTestedAt: new Date().toISOString(),
      }, newEncryptedKey);
      response.json({ connectionState: "connected", availableModelCount: models.length, selectedModelAvailable: models.includes(profile.model) });
    }),
  );

  router.put(
    "/ai/providers/:id",
    asyncRoute((request, response) => {
      const id = getRouteParam(request, "id");
      const parsed = providerInputSchema.safeParse(request.body);
      if (!parsed.success || parsed.data.provider !== id) {
        throw new ApiError("AI provider configuration is invalid.", 400);
      }
      const services = getServices();
      const previous = services.store.getAiProviderProfile(id);
      const encryptedKey = parsed.data.apiKey?.trim()
        ? new CredentialVault().encrypt(parsed.data.apiKey.trim())
        : undefined;
      const unchanged = previous !== undefined &&
        previous.model === parsed.data.model &&
        previous.baseUrl === parsed.data.baseUrl &&
        previous.cloudDataAuthorized === parsed.data.cloudDataAuthorized &&
        encryptedKey === undefined;
      const saved = services.store.saveAiProviderProfile({
        id,
        provider: parsed.data.provider,
        model: parsed.data.model,
        baseUrl: parsed.data.baseUrl,
        isDefault: previous?.isDefault ?? false,
        connectionState: unchanged ? previous?.connectionState ?? "not-tested" : "not-tested",
        cloudDataAuthorized: parsed.data.cloudDataAuthorized,
        lastTestedAt: unchanged ? previous?.lastTestedAt ?? null : null,
      }, encryptedKey);
      response.json(saved);
    }),
  );

  router.post(
    "/ai/providers/:id/default",
    asyncRoute((request, response) => {
      const profile = getServices().store.getAiProviderProfile(getRouteParam(request, "id"));
      if (!profile) throw new ApiError("AI provider configuration was not found.", 404);
      if (profile.provider !== "ollama" && !profile.cloudDataAuthorized) {
        throw new ApiError("Confirm company authorization for cloud AI before setting this provider as default.", 409);
      }
      if (profile.provider !== "ollama" && !profile.hasApiKey) {
        throw new ApiError("Configure an API key before setting this provider as default.", 409);
      }
      if (profile.connectionState !== "connected") {
        throw new ApiError("Test the provider connection before setting it as default.", 409);
      }
      response.json(getServices().store.setDefaultAiProvider(profile.id));
    }),
  );

  router.delete(
    "/ai/providers/:id",
    asyncRoute((request, response) => {
      const id = getRouteParam(request, "id");
      if (!providerKinds.includes(id as AiProviderKind) || id === "ollama") {
        throw new ApiError("The default Ollama provider cannot be disconnected.", 400);
      }
      getServices().store.deleteAiProviderProfile(id);
      response.json(getServices().store.getAiProviderSettings());
    }),
  );

  router.get(
    "/azure-devops/config",
    asyncRoute(async (_request, response) => {
      response.json(await getServices().azureDevOps.validateSavedConnection());
    }),
  );

  router.put(
    "/azure-devops/config",
    asyncRoute((request, response) => {
      const parsed = azureConfigurationSchema.safeParse(request.body);
      if (!parsed.success) throw new ApiError("Azure DevOps configuration is invalid.", 400);
      response.json(getServices().azureDevOps.saveDisconnected({
        organizationUrl: parsed.data.organizationUrl,
        project: parsed.data.project,
        qaUserIdentity: parsed.data.qaUserIdentity,
        connectionState: "not-connected",
        dataSource: "mock",
      }, parsed.data.pat));
    }),
  );

  router.post(
    "/azure-devops/test",
    asyncRoute(async (request, response) => {
      const parsed = azureConfigurationSchema.safeParse(request.body);
      if (!parsed.success) throw new ApiError("Azure DevOps configuration is invalid.", 400);
      response.json(await getServices().azureDevOps.testAndSave({
        organizationUrl: parsed.data.organizationUrl,
        project: parsed.data.project,
        qaUserIdentity: parsed.data.qaUserIdentity,
        connectionState: "not-connected",
        dataSource: "mock",
      }, parsed.data.pat));
    }),
  );

  router.post(
    "/azure-devops/disconnect",
    asyncRoute((_request, response) => {
      response.json(getServices().azureDevOps.disconnect());
    }),
  );

  router.get(
    "/azure-devops/status",
    asyncRoute((_request, response) => {
      response.json(getServices().azureDevOps.getStatus());
    }),
  );

  router.get(
    "/azure-devops/stories/:id/bugs",
    asyncRoute(async (request, response) => {
      response.json({ items: await getServices().azureDevOps.linkedBugs(getRouteParam(request, "id")) });
    }),
  );

  router.get(
    "/azure-devops/test-plans",
    asyncRoute(async (_request, response) => {
      response.json(await getServices().azureDevOps.testPlans());
    }),
  );

  router.post(
    "/bugs/assist",
    asyncRoute(async (request, response) => {
      const input = z
        .object({
          description: z.string().trim().min(5),
          storyId: z.string().nullable().optional(),
          environment: z.string().optional(),
        })
        .safeParse(request.body);
      if (!input.success) {
        throw new ApiError("Describe the issue before generating a bug draft.", 400);
      }
      const services = getServices();
      const story = input.data.storyId
        ? findStoryOrThrow(services, input.data.storyId)
        : undefined;
      const fields = await prepareBugReport(input.data.description, {
        story,
        environment: input.data.environment,
      }, services.aiProviders.createClient());
      const now = new Date().toISOString();
      const report: BugReportDraft = {
        ...fields,
        id: randomUUID(),
        storyId: story?.id ?? null,
        duplicateCandidates: services.azureDevOps.findPossibleDuplicateBugs(fields),
        status: "draft",
        source: "ai-draft",
        createdAt: now,
        updatedAt: now,
      };
      response.status(201).json(services.store.saveBugDraft(report));
    }),
  );

  router.get(
    "/bugs",
    asyncRoute((_request, response) => {
      response.json({
        items: getServices().store.listBugDrafts(),
        source: "Local AI bug drafts",
        azureDevOpsConnection: "Not Connected",
      });
    }),
  );

  router.put(
    "/bugs/:id",
    asyncRoute((request, response) => {
      const services = getServices();
      const existing = services.store.getBugDraft(getRouteParam(request, "id"));
      const parsed = bugUpdateSchema.safeParse(request.body);
      if (!existing) {
        throw new ApiError("Bug draft was not found.", 404);
      }
      if (!parsed.success) {
        throw new ApiError("Bug draft fields are invalid.", 400);
      }
      const saved = services.store.updateBugDraft({ ...existing, ...parsed.data });
      response.json(saved);
    }),
  );

  router.post(
    "/bugs/:id/approve",
    asyncRoute((request, response) => {
      const services = getServices();
      const existing = services.store.getBugDraft(getRouteParam(request, "id"));
      if (!existing) {
        throw new ApiError("Bug draft was not found.", 404);
      }
      const approved = services.store.updateBugDraft({ ...existing, status: "approved" });
      response.json(approved);
    }),
  );

  router.post(
    "/bugs/:id/submit",
    asyncRoute(async (request, response) => {
      const services = getServices();
      if (services.azureDevOps.getStatus().connectionState !== "Connected") {
        throw new AzureDevOpsNotConnectedError();
      }
      const report = services.store.getBugDraft(getRouteParam(request, "id"));
      if (!report || report.status !== "approved") throw new ApiError("Approve a saved bug draft before submitting it.", 409);
      const workItem = await services.azureDevOps.createBugInAzureDevOps(report);
      const azureWorkItemId =
        typeof workItem === "object" && workItem !== null && "id" in workItem &&
        (typeof workItem.id === "number" || typeof workItem.id === "string")
          ? String(workItem.id)
          : undefined;
      const submitted = services.store.updateBugDraft({
        ...report,
        status: "submitted",
        ...(azureWorkItemId ? { azureWorkItemId } : {}),
      });
      response.status(201).json({ workItem, draft: submitted });
    }),
  );

  router.get(
    "/reports",
    asyncRoute((_request, response) => {
      response.json(getServices().store.listReleaseReports());
    }),
  );

  router.post(
    "/reports/generate",
    asyncRoute(async (request, response) => {
      const input = z.object({ releaseName: z.string().trim().min(1) }).safeParse(request.body);
      if (!input.success) {
        throw new ApiError("A release name is required.", 400);
      }
      const services = getServices();
      const stories = services.store.listStories();
      const reviews = stories
        .map((story) => services.store.getLatestReview(story.id))
        .filter((record) => record !== undefined);
      const sourceRecords = {
        storySource: "MOCK",
        storyCount: stories.length,
        storyIds: stories.map((story) => story.id),
        analyzedStoryCount: reviews.filter((record) => record.review.analysis).length,
        generatedTestCaseCount: reviews.reduce(
          (total, record) => total + record.review.testCases.length,
          0,
        ),
        approvedReviewCount: reviews.filter((record) => record.status === "approved").length,
        draftBugCount: services.store.listBugDrafts().length,
        executionEvidenceAvailable: false,
        liveAzureDevOpsDataAvailable: false,
      };
      const generated = await prepareReleaseReport(input.data.releaseName, sourceRecords, getServices().aiProviders.createClient());
      const now = new Date().toISOString();
      const report: ReleaseQaReport = {
        ...generated,
        id: randomUUID(),
        title: `Release QA Report - ${input.data.releaseName}`,
        releaseName: input.data.releaseName,
        qaSignOff: "Pending QA sign-off. No approval or execution result has been recorded.",
        status: "draft",
        source: "local-records",
        createdAt: now,
        updatedAt: now,
      };
      response.status(201).json(services.store.saveReleaseReport(report));
    }),
  );

  router.put(
    "/reports/:id",
    asyncRoute((request, response) => {
      const parsed = releaseUpdateSchema.safeParse(request.body);
      const existing = getServices()
        .store.listReleaseReports()
        .find((report) => report.id === getRouteParam(request, "id"));
      if (!existing) {
        throw new ApiError("Release report was not found.", 404);
      }
      if (!parsed.success) {
        throw new ApiError("Release report fields are invalid.", 400);
      }
      const updated: ReleaseQaReport = {
        ...existing,
        ...parsed.data,
        updatedAt: new Date().toISOString(),
      };
      response.json(getServices().store.saveReleaseReport(updated));
    }),
  );

  router.post(
    "/reports/:id/sign-off",
    asyncRoute((request, response) => {
      const parsed = z.object({ approved: z.literal(true) }).safeParse(request.body);
      const services = getServices();
      const existing = services.store.listReleaseReports().find(
        (report) => report.id === getRouteParam(request, "id"),
      );
      if (!existing) {
        throw new ApiError("Release report was not found.", 404);
      }
      if (!parsed.success) {
        throw new ApiError("Explicit QA confirmation is required for sign-off.", 400);
      }
      response.json(
        services.store.saveReleaseReport({
          ...existing,
          status: "approved",
          qaSignOff: "Approved by QA in this local application.",
          updatedAt: new Date().toISOString(),
        }),
      );
    }),
  );

  return router;
}
