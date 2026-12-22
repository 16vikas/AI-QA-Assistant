import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserStory } from "@ai-qa-assistant/shared";
import { generateQaReview } from "./index.js";

const story: UserStory = {
  id: "STORY-42",
  title: "Update profile",
  description: "As a user, I can update my profile.",
  acceptanceCriteria: ["Name is required.", "Email must be valid."],
};

const categories = ["positive", "negative", "boundary", "edge", "validation"] as const;

function makeReviewContent() {
  return {
    gaps: [
      {
        title: "Name length is unspecified",
        description: "No minimum or maximum name length is stated.",
        severity: "medium",
        clarificationQuestion: "What name length limits should apply?",
      },
    ],
    scenarios: categories.map((category, index) => ({
      id: `scenario-${index + 1}`,
      title: `${category} profile update`,
      description: `Review the ${category} behavior.`,
      category,
      requiresClarification: category === "boundary",
    })),
    testCases: categories.map((category, index) => ({
      id: `test-${index + 1}`,
      scenarioId: `scenario-${index + 1}`,
      title: `${category} profile test`,
      steps: [`Run the ${category} profile check.`],
      expectedResult:
        category === "boundary"
          ? "Expected behavior requires clarification."
          : `The ${category} behavior matches the acceptance criteria.`,
      category,
    })),
  };
}

function mockOllama(content: string, status = 200, doneReason = "stop") {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ message: { content }, done_reason: doneReason }),
        { status, headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("generateQaReview", () => {
  it("sends the complete story to local qwen3 with thinking disabled and validates results", async () => {
    mockOllama(JSON.stringify(makeReviewContent()));

    const review = await generateQaReview(story);
    const fetchMock = vi.mocked(fetch);
    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init?.body as string);

    expect(url).toBe("http://127.0.0.1:11434/api/chat");
    expect(body).toMatchObject({ model: "qwen3:4b", think: false, stream: false });
    expect(body.messages[1].content).toContain('"title": "Update profile"');
    expect(body.messages[1].content).toContain('"description": "As a user, I can update my profile."');
    expect(body.messages[1].content).toContain('"Name is required."');
    expect(body.messages[1].content).toContain("do not repeat it as the response");
    expect(body.messages[0].content).toContain("Do not include Markdown, code fences");
    expect(body.messages[0].content).toContain('"requiresClarification": true');
    expect(body.messages[0].content).toContain('"scenarioId": "scenario-5"');
    expect(body.format).toMatchObject({
      type: "object",
      required: ["gaps", "scenarios", "testCases"],
      properties: {
        scenarios: { minItems: 5 },
        testCases: { minItems: 5 },
      },
    });
    expect(review.gaps[0].clarificationQuestion).toBe("What name length limits should apply?");
    expect(review.testCases.map((testCase) => testCase.category)).toEqual(categories);
    expect(review.testCases[0].scenarioId).toBe("STORY-42-scenario-1");
  });

  it("reports invalid model JSON", async () => {
    mockOllama("this is not JSON");

    await expect(generateQaReview(story)).rejects.toMatchObject({ code: "invalid_json" });
  });

  it("rejects schema-invalid output", async () => {
    const content = makeReviewContent();
    content.testCases.pop();
    mockOllama(JSON.stringify(content));

    await expect(generateQaReview(story)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reports missing top-level fields by path", async () => {
    mockOllama(JSON.stringify(story), 200, "stop");

    const error: unknown = await generateQaReview(story).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "invalid_response",
      message: expect.stringContaining("$.gaps: Required; $.scenarios: Required; $.testCases: Required"),
    });
    if (!(error instanceof Error)) {
      throw new Error("Expected an Ollama validation error.");
    }
    expect(error.message).toContain(
      "response root keys: id, title, description, acceptanceCriteria",
    );
    expect(error.message).toContain("done_reason: stop");
    expect(error.message).not.toContain(story.description);
  });

  it("rejects malformed Ollama response envelopes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: { content: 42 }, done_reason: "stop" })),
      ),
    );

    await expect(generateQaReview(story)).rejects.toMatchObject({ code: "upstream" });
  });

  it("reports Ollama API errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));

    await expect(generateQaReview(story)).rejects.toMatchObject({ code: "upstream" });
  });

  it("aborts and reports a timed-out Ollama request", async () => {
    vi.stubEnv("OLLAMA_TIMEOUT_MS", "5");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );

    await expect(generateQaReview(story)).rejects.toMatchObject({ code: "timeout" });
  });
});
