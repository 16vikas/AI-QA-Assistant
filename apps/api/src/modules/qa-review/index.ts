import type { QaReview, UserStory } from "@ai-qa-assistant/shared";
import { OllamaError, requestOllama } from "./ollama-client.js";
import { ollamaResponseFormat, parseReviewContent, type ReviewContent } from "./schema.js";
import type { AiProviderClient } from "../ai-providers/provider-service.js";

export async function generateQaReview(story: UserStory, provider?: AiProviderClient): Promise<QaReview> {
  const completeStory = JSON.stringify(
    {
      id: story.id,
      title: story.title,
      description: story.description,
      acceptanceCriteria: story.acceptanceCriteria,
    },
    null,
    2,
  );
  let parsedContent: unknown;
  let doneReason: string | undefined;
  if (provider) {
    parsedContent = await provider.generateJson({
      systemPrompt: "Return only the complete QA review JSON object required by the schema. Do not invent business rules.",
      userContent: completeStory,
      schemaName: "qa_review",
      schema: ollamaResponseFormat,
    });
  } else {
    const ollamaResponse = await requestOllama(completeStory);
    doneReason = ollamaResponse.doneReason;
    try {
      parsedContent = JSON.parse(ollamaResponse.content);
    } catch {
      const completionInfo = ollamaResponse.doneReason
        ? ` The model stopped with done_reason "${ollamaResponse.doneReason}".`
        : "";
      throw new OllamaError(
        `Ollama returned invalid JSON in message.content.${completionInfo}`,
        "invalid_json",
      );
    }
  }

  let content: ReviewContent;
  try {
    content = parseReviewContent(parsedContent);
  } catch (error) {
    const rootDescription =
      typeof parsedContent === "object" && parsedContent !== null
        ? `response root keys: ${Object.keys(parsedContent).slice(0, 20).join(", ") || "(none)"}`
        : `response root type: ${Array.isArray(parsedContent) ? "array" : typeof parsedContent}`;
    const completionInfo = doneReason
      ? `; done_reason: ${doneReason}`
      : "";
    throw new OllamaError(
      `${error instanceof Error ? error.message : "The local model returned an invalid QA review."} (${rootDescription}${completionInfo})`,
      "invalid_response",
    );
  }
  return {
    userStory: story,
    gaps: content.gaps.map((gap, index) => ({ ...gap, id: `${story.id}-gap-${index + 1}` })),
    scenarios: content.scenarios.map((scenario) => ({
      ...scenario,
      id: `${story.id}-${scenario.id}`,
    })),
    testCases: content.testCases.map((testCase) => ({
      ...testCase,
      id: `${story.id}-${testCase.id}`,
      scenarioId: `${story.id}-${testCase.scenarioId}`,
      status: "draft",
    })),
    status: "draft",
  };
}
