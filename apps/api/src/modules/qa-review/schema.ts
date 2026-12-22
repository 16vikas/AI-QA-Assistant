import { z } from "zod";

const categories = ["positive", "negative", "boundary", "edge", "validation"] as const;

export const ollamaResponseFormat = {
  type: "object",
  additionalProperties: false,
  required: ["gaps", "scenarios", "testCases"],
  properties: {
    gaps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "description", "severity", "clarificationQuestion"],
        properties: {
          title: { type: "string", minLength: 1 },
          description: { type: "string", minLength: 1 },
          severity: { type: "string", enum: ["low", "medium", "high"] },
          clarificationQuestion: { type: "string", minLength: 1 },
        },
      },
    },
    scenarios: {
      type: "array",
      minItems: categories.length,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "description", "category", "requiresClarification"],
        properties: {
          id: { type: "string", pattern: "^scenario-\\d+$" },
          title: { type: "string", minLength: 1 },
          description: { type: "string", minLength: 1 },
          category: { type: "string", enum: categories },
          requiresClarification: { type: "boolean" },
        },
      },
    },
    testCases: {
      type: "array",
      minItems: categories.length,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "scenarioId", "title", "steps", "expectedResult", "category"],
        properties: {
          id: { type: "string", pattern: "^test-\\d+$" },
          scenarioId: { type: "string", pattern: "^scenario-\\d+$" },
          title: { type: "string", minLength: 1 },
          steps: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          expectedResult: { type: "string", minLength: 1 },
          category: { type: "string", enum: categories },
        },
      },
    },
  },
} as const;

const reviewContentSchema = z
  .object({
    gaps: z.array(
      z.object({
        title: z.string().min(1),
        description: z.string().min(1),
        severity: z.enum(["low", "medium", "high"]),
        clarificationQuestion: z.string().min(1),
      }),
    ),
    scenarios: z.array(
      z.object({
        id: z.string().regex(/^scenario-\d+$/),
        title: z.string().min(1),
        description: z.string().min(1),
        category: z.enum(categories),
        requiresClarification: z.boolean(),
      }),
    ),
    testCases: z.array(
      z.object({
        id: z.string().regex(/^test-\d+$/),
        scenarioId: z.string().regex(/^scenario-\d+$/),
        title: z.string().min(1),
        steps: z.array(z.string().min(1)).min(1),
        expectedResult: z.string().min(1),
        category: z.enum(categories),
      }),
    ),
  })
  .superRefine((review, context) => {
    const scenarioIds = new Set<string>();
    for (const scenario of review.scenarios) {
      if (scenarioIds.has(scenario.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Scenario ID ${scenario.id} is duplicated.`,
          path: ["scenarios"],
        });
      }
      scenarioIds.add(scenario.id);
    }

    const testCaseIds = new Set<string>();
    for (const testCase of review.testCases) {
      const scenario = review.scenarios.find((item) => item.id === testCase.scenarioId);
      if (!scenario) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Test case ${testCase.id} references an unknown scenario.`,
          path: ["testCases"],
        });
      } else if (scenario.category !== testCase.category) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Test case ${testCase.id} does not match its scenario category.`,
          path: ["testCases"],
        });
      }
      if (testCaseIds.has(testCase.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Test case ID ${testCase.id} is duplicated.`,
          path: ["testCases"],
        });
      }
      testCaseIds.add(testCase.id);
    }

    for (const category of categories) {
      if (!review.scenarios.some((scenario) => scenario.category === category)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `At least one ${category} scenario is required.`,
          path: ["scenarios"],
        });
      }
      if (!review.testCases.some((testCase) => testCase.category === category)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `At least one ${category} test case is required.`,
          path: ["testCases"],
        });
      }
    }
  });

export type ReviewContent = z.infer<typeof reviewContentSchema>;

function formatIssuePath(path: (string | number)[]): string {
  return path.reduce<string>((formatted, part) => {
    if (typeof part === "number") {
      return `${formatted}[${part}]`;
    }

    return `${formatted}${formatted ? "." : ""}${part}`;
  }, "$");
}

export function parseReviewContent(value: unknown): ReviewContent {
  const result = reviewContentSchema.safeParse(value);
  if (!result.success) {
    throw new Error(
      `The local model returned data that failed review validation: ${result.error.issues
        .map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`)
        .join("; ")}`,
    );
  }

  return result.data;
}
