import { z } from "zod";
import type {
  BugReportDraft,
  Priority,
  RequirementAnalysis,
  ReleaseQaReport,
  TestCase,
  TestCaseReviewFinding,
  TestCategory,
  TestScenario,
  UserStory,
} from "@ai-qa-assistant/shared";
import { OllamaError, requestOllamaTask } from "../qa-review/ollama-client.js";
import type { AiProviderClient } from "../ai-providers/provider-service.js";

const categories = [
  "positive",
  "negative",
  "boundary",
  "edge",
  "validation",
  "integration",
  "business-rule",
  "regression",
] as const satisfies readonly TestCategory[];
const priorities = ["low", "medium", "high", "critical"] as const satisfies readonly Priority[];

const requirementAnalysisSchema = z.object({
  summary: z.string().min(1),
  gaps: z.array(
    z.object({
      title: z.string().min(1),
      description: z.string().min(1),
      severity: z.enum(["low", "medium", "high"]),
      clarificationQuestion: z.string().min(1),
    }),
  ),
  businessRules: z.array(z.string()),
  dependencies: z.array(z.string()),
  validations: z.array(z.string()),
  missingRequirements: z.array(z.string()),
  ambiguities: z.array(z.string()),
  questions: z.array(z.string()),
  risks: z.array(z.string()),
  recommendations: z.array(z.string()),
});

const scenarioSchema = z.object({
  scenarios: z.array(
    z.object({
      title: z.string().min(1),
      description: z.string().min(1),
      category: z.enum(categories),
      requirementReference: z.string().nullable(),
      priority: z.enum(priorities).nullable(),
      expectedOutcome: z.string().min(1),
      requiresClarification: z.boolean(),
    }),
  ),
});

const testCaseSchema = z.object({
  testCases: z.array(
    z.object({
      scenarioIndex: z.number().int().nonnegative(),
      title: z.string().min(1),
      preconditions: z.array(z.string()),
      testData: z.array(z.string()),
      steps: z.array(z.string().min(1)).min(1),
      expectedResult: z.string().min(1),
      category: z.enum(categories),
      priority: z.enum(priorities).nullable(),
      requirementReference: z.string().nullable(),
    }),
  ),
});

const testCaseReviewSchema = z.object({
  summary: z.string().min(1),
  findings: z.array(
    z.object({
      testCaseIndex: z.number().int().nonnegative().nullable(),
      category: z.enum([
        "missing-steps",
        "unclear-expected-result",
        "duplicate",
        "missing-negative",
        "missing-boundary",
        "requirement-reference",
        "test-data",
        "ambiguity",
        "other",
      ]),
      severity: z.enum(["low", "medium", "high"]),
      description: z.string().min(1),
      suggestion: z.string().min(1),
    }),
  ),
});

const bugDraftSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  preconditions: z.string().nullable(),
  steps: z.array(z.string()),
  expectedResult: z.string().nullable(),
  actualResult: z.string().nullable(),
  environment: z.string().nullable(),
  severity: z.enum(["low", "medium", "high", "critical"]).nullable(),
  priority: z.enum(priorities).nullable(),
  missingInformation: z.array(z.string()),
  followUpQuestions: z.array(z.string()),
});

const analysisFormat = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "gaps",
    "businessRules",
    "dependencies",
    "validations",
    "missingRequirements",
    "ambiguities",
    "questions",
    "risks",
    "recommendations",
  ],
  properties: {
    summary: { type: "string" },
    gaps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "description", "severity", "clarificationQuestion"],
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          severity: { type: "string", enum: ["low", "medium", "high"] },
          clarificationQuestion: { type: "string" },
        },
      },
    },
    businessRules: { type: "array", items: { type: "string" } },
    dependencies: { type: "array", items: { type: "string" } },
    validations: { type: "array", items: { type: "string" } },
    missingRequirements: { type: "array", items: { type: "string" } },
    ambiguities: { type: "array", items: { type: "string" } },
    questions: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
    recommendations: { type: "array", items: { type: "string" } },
  },
} as const;

const scenarioFormat = {
  type: "object",
  additionalProperties: false,
  required: ["scenarios"],
  properties: {
    scenarios: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title",
          "description",
          "category",
          "requirementReference",
          "priority",
          "expectedOutcome",
          "requiresClarification",
        ],
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          category: { type: "string", enum: categories },
          requirementReference: { type: ["string", "null"] },
          priority: { type: ["string", "null"], enum: [...priorities, null] },
          expectedOutcome: { type: "string" },
          requiresClarification: { type: "boolean" },
        },
      },
    },
  },
} as const;

const testCaseFormat = {
  type: "object",
  additionalProperties: false,
  required: ["testCases"],
  properties: {
    testCases: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "scenarioIndex",
          "title",
          "preconditions",
          "testData",
          "steps",
          "expectedResult",
          "category",
          "priority",
          "requirementReference",
        ],
        properties: {
          scenarioIndex: { type: "integer", minimum: 0 },
          title: { type: "string" },
          preconditions: { type: "array", items: { type: "string" } },
          testData: { type: "array", items: { type: "string" } },
          steps: { type: "array", minItems: 1, items: { type: "string" } },
          expectedResult: { type: "string" },
          category: { type: "string", enum: categories },
          priority: { type: ["string", "null"], enum: [...priorities, null] },
          requirementReference: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

const reviewFormat = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings"],
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["testCaseIndex", "category", "severity", "description", "suggestion"],
        properties: {
          testCaseIndex: { type: ["integer", "null"], minimum: 0 },
          category: {
            type: "string",
            enum: [
              "missing-steps",
              "unclear-expected-result",
              "duplicate",
              "missing-negative",
              "missing-boundary",
              "requirement-reference",
              "test-data",
              "ambiguity",
              "other",
            ],
          },
          severity: { type: "string", enum: ["low", "medium", "high"] },
          description: { type: "string" },
          suggestion: { type: "string" },
        },
      },
    },
  },
} as const;

const bugFormat = {
  type: "object",
  additionalProperties: false,
  required: [
    "title",
    "description",
    "preconditions",
    "steps",
    "expectedResult",
    "actualResult",
    "environment",
    "severity",
    "priority",
    "missingInformation",
    "followUpQuestions",
  ],
  properties: {
    title: { type: "string" },
    description: { type: "string" },
    preconditions: { type: ["string", "null"] },
    steps: { type: "array", items: { type: "string" } },
    expectedResult: { type: ["string", "null"] },
    actualResult: { type: ["string", "null"] },
    environment: { type: ["string", "null"] },
    severity: { type: ["string", "null"], enum: ["low", "medium", "high", "critical", null] },
    priority: { type: ["string", "null"], enum: [...priorities, null] },
    missingInformation: { type: "array", items: { type: "string" } },
    followUpQuestions: { type: "array", items: { type: "string" } },
  },
} as const;

const releaseReportSchema = z.object({
  overview: z.string().min(1),
  scope: z.string().min(1),
  storySummary: z.string().min(1),
  testingSummary: z.string().min(1),
  defectsSummary: z.string().min(1),
  validationSummary: z.string().min(1),
  knownIssues: z.array(z.string()),
});

const releaseReportFormat = {
  type: "object",
  additionalProperties: false,
  required: [
    "overview",
    "scope",
    "storySummary",
    "testingSummary",
    "defectsSummary",
    "validationSummary",
    "knownIssues",
  ],
  properties: {
    overview: { type: "string" },
    scope: { type: "string" },
    storySummary: { type: "string" },
    testingSummary: { type: "string" },
    defectsSummary: { type: "string" },
    validationSummary: { type: "string" },
    knownIssues: { type: "array", items: { type: "string" } },
  },
} as const;

async function requestStructured<T>(
  instruction: string,
  input: unknown,
  format: object,
  schema: z.ZodType<T>,
  provider?: AiProviderClient,
  schemaName = "qa_result",
): Promise<T> {
  const systemPrompt = `You are a QA management assistant. Return only JSON conforming to the supplied output schema. ${instruction}`;
  const userContent = JSON.stringify(input, null, 2);
  let parsed: unknown;
  if (provider) {
    parsed = await provider.generateJson({ systemPrompt, userContent, schemaName, schema: format });
  } else {
    const response = await requestOllamaTask(systemPrompt, userContent, format);
    try {
      parsed = JSON.parse(response.content);
    } catch {
      throw new OllamaError("Ollama returned invalid JSON for this QA operation.", "invalid_json");
    }
  }

  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    const details = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
      .join("; ");
    throw new OllamaError(`Ollama output failed validation: ${details}`, "invalid_response");
  }
  return validated.data;
}

export async function analyzeStory(story: UserStory, provider?: AiProviderClient): Promise<RequirementAnalysis> {
  const analysis = await requestStructured(
    "Analyze only the complete supplied story. Separate explicit facts from uncertainty. Never infer a business rule. Use empty arrays for unsupported categories and add questions for unclear behavior.",
    story,
    analysisFormat,
    requirementAnalysisSchema,
    provider,
    "requirement_analysis",
  );
  return {
    ...analysis,
    gaps: analysis.gaps.map((gap, index) => ({
      ...gap,
      id: `${story.id}-analysis-gap-${index + 1}`,
    })),
  };
}

export async function generateStoryScenarios(
  story: UserStory,
  analysis: RequirementAnalysis,
  provider?: AiProviderClient,
): Promise<TestScenario[]> {
  const result = await requestStructured(
    "Generate applicable scenarios from this story and analysis. Cover positive, negative, boundary, edge, validation, integration, business-rule and regression categories where supported. Do not invent missing behavior: mark uncertain cases as requiring clarification, leave priority or requirement reference null if unavailable, and use only criteria references supplied.",
    { story, analysis },
    scenarioFormat,
    scenarioSchema,
    provider,
    "test_scenarios",
  );
  return result.scenarios.map((scenario, index) => ({
    id: `${story.id}-scenario-${index + 1}`,
    ...scenario,
  }));
}

export async function generateStoryTestCases(
  story: UserStory,
  scenarios: TestScenario[],
  provider?: AiProviderClient,
): Promise<TestCase[]> {
  const result = await requestStructured(
    "Generate one or more detailed manual test cases for each supplied scenario. scenarioIndex is zero-based. Do not add a scenario or business rule. Use empty preconditions/testData arrays and null priority/reference when the story does not provide those facts.",
    { story, scenarios },
    testCaseFormat,
    testCaseSchema,
    provider,
    "test_cases",
  );
  return result.testCases.map((testCase, index) => {
    const scenario = scenarios[testCase.scenarioIndex];
    if (!scenario) {
      throw new OllamaError(
        `Generated test case ${index + 1} references missing scenario index ${testCase.scenarioIndex}.`,
        "invalid_response",
      );
    }
    return {
      id: `${story.id}-test-${index + 1}`,
      scenarioId: scenario.id,
      title: testCase.title,
      preconditions: testCase.preconditions,
      testData: testCase.testData,
      steps: testCase.steps,
      expectedResult: testCase.expectedResult,
      category: testCase.category,
      priority: testCase.priority,
      requirementReference: testCase.requirementReference,
      status: "draft",
    };
  });
}

export async function reviewStoryTestCases(
  story: UserStory,
  testCases: TestCase[],
  provider?: AiProviderClient,
): Promise<{ summary: string; findings: TestCaseReviewFinding[] }> {
  const result = await requestStructured(
    "Review these test cases for missing steps, unclear expected results, duplicates, missing negative or boundary coverage, invalid requirement references, incomplete test data, and ambiguity. Report findings, never approve cases, and do not invent requirements.",
    { story, testCases },
    reviewFormat,
    testCaseReviewSchema,
    provider,
    "test_case_review",
  );
  return {
    summary: result.summary,
    findings: result.findings.map((finding, index) => ({
      id: `finding-${index + 1}`,
      testCaseId:
        finding.testCaseIndex === null ? null : testCases[finding.testCaseIndex]?.id ?? null,
      category: finding.category,
      severity: finding.severity,
      description: finding.description,
      suggestion: finding.suggestion,
    })),
  };
}

export type BugReportAiFields = Omit<
  BugReportDraft,
  "id" | "storyId" | "duplicateCandidates" | "status" | "source" | "createdAt" | "updatedAt"
>;

export function prepareBugReport(
  issueDescription: string,
  context: { story?: UserStory; environment?: string } = {},
  provider?: AiProviderClient,
): Promise<BugReportAiFields> {
  return requestStructured(
    "Convert the supplied QA report into concise professional bug fields. Preserve its meaning. Do not invent steps, expected/actual results, environment, severity or priority. Return null or an empty array when information is absent, and list missingInformation and followUpQuestions.",
    { issueDescription, ...context },
    bugFormat,
    bugDraftSchema,
    provider,
    "bug_report",
  );
}

export type ReleaseReportAiFields = Pick<
  ReleaseQaReport,
  | "overview"
  | "scope"
  | "storySummary"
  | "testingSummary"
  | "defectsSummary"
  | "validationSummary"
  | "knownIssues"
>;

export function prepareReleaseReport(
  releaseName: string,
  sourceRecords: unknown,
  provider?: AiProviderClient,
): Promise<ReleaseReportAiFields> {
  return requestStructured(
    "Prepare a concise release QA report from these local records only. Do not invent test execution results, defect counts, Azure DevOps state, validation outcomes, or approval. Clearly state when execution evidence is unavailable and mark mock-source material as mock. Return only report sections, not an approval.",
    { releaseName, sourceRecords },
    releaseReportFormat,
    releaseReportSchema,
    provider,
    "release_qa_report",
  );
}
