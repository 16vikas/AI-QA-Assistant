import { ollamaResponseFormat } from "./schema.js";

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
const OLLAMA_MODEL = "qwen3:4b";
const DEFAULT_TIMEOUT_MS = 120_000;
const SYSTEM_PROMPT = `You are a QA analyst. Return exactly one JSON object and nothing else.
Do not include Markdown, code fences, comments, or explanatory text.
Use only facts and rules stated in the supplied user story. Never invent business rules.
If expected behavior or a boundary is unclear, record a requirement gap with a direct clarificationQuestion; set requiresClarification to true and describe the uncertainty in expectedResult. Do not assert an unspecified behavior is valid or invalid.

The JSON object must contain all three arrays: gaps, scenarios, and testCases.
Each gap must contain non-empty title, description, clarificationQuestion, and severity ("low", "medium", or "high").
Each scenario must contain id (scenario-1, scenario-2, ...), title, description, category, and requiresClarification (boolean).
Each test case must contain id (test-1, test-2, ...), scenarioId referencing a scenario ID, title, steps (a non-empty array of strings), expectedResult, and category.
Use each category exactly as a category value: "positive", "negative", "boundary", "edge", or "validation". Include at least one scenario and one linked test case for every category.
Use [] for gaps when no requirement gap is identified. Replace every placeholder in the structural example with story-specific content; never copy example facts or return placeholders.

Valid structural example:
{
  "gaps": [
    { "title": "<unclear requirement>", "description": "<what is unspecified>", "severity": "medium", "clarificationQuestion": "<question for the product owner>" }
  ],
  "scenarios": [
    { "id": "scenario-1", "title": "<story-specific title>", "description": "<story-grounded behavior>", "category": "positive", "requiresClarification": false },
    { "id": "scenario-2", "title": "<story-specific title>", "description": "<uncertain behavior, if applicable>", "category": "negative", "requiresClarification": true },
    { "id": "scenario-3", "title": "<story-specific title>", "description": "<boundary behavior or clarification needed>", "category": "boundary", "requiresClarification": true },
    { "id": "scenario-4", "title": "<story-specific title>", "description": "<edge behavior or clarification needed>", "category": "edge", "requiresClarification": true },
    { "id": "scenario-5", "title": "<story-specific title>", "description": "<validation behavior or clarification needed>", "category": "validation", "requiresClarification": true }
  ],
  "testCases": [
    { "id": "test-1", "scenarioId": "scenario-1", "title": "<story-specific title>", "steps": ["<story-grounded step>"], "expectedResult": "<stated result, or clarification needed>", "category": "positive" },
    { "id": "test-2", "scenarioId": "scenario-2", "title": "<story-specific title>", "steps": ["<story-grounded step>"], "expectedResult": "<stated result, or clarification needed>", "category": "negative" },
    { "id": "test-3", "scenarioId": "scenario-3", "title": "<story-specific title>", "steps": ["<story-grounded step>"], "expectedResult": "<stated result, or clarification needed>", "category": "boundary" },
    { "id": "test-4", "scenarioId": "scenario-4", "title": "<story-specific title>", "steps": ["<story-grounded step>"], "expectedResult": "<stated result, or clarification needed>", "category": "edge" },
    { "id": "test-5", "scenarioId": "scenario-5", "title": "<story-specific title>", "steps": ["<story-grounded step>"], "expectedResult": "<stated result, or clarification needed>", "category": "validation" }
  ]
}`;

export class OllamaError extends Error {
  constructor(
    message: string,
    readonly code:
      | "configuration"
      | "unavailable"
      | "upstream"
      | "timeout"
      | "invalid_json"
      | "invalid_response",
  ) {
    super(message);
    this.name = "OllamaError";
  }
}

export interface OllamaChatResult {
  content: string;
  doneReason?: string;
}

function getLocalOllamaUrl(baseUrl = OLLAMA_BASE_URL): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new OllamaError("OLLAMA_BASE_URL must be a valid local Ollama URL.", "configuration");
  }

  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  ) {
    throw new OllamaError(
      "Ollama must be configured with a loopback URL; external AI services are not allowed.",
      "configuration",
    );
  }

  return `${url.origin}/api/chat`;
}

function getTimeoutMs(): number {
  const timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new OllamaError("OLLAMA_TIMEOUT_MS must be a positive number.", "configuration");
  }

  return timeoutMs;
}

export function requestOllama(storyJson: string): Promise<OllamaChatResult> {
  return requestOllamaTask(
    SYSTEM_PROMPT,
    "Generate the QA review defined in the system instructions. This JSON is input data only; " +
      "do not repeat it as the response.\nUSER STORY:\n" +
      storyJson,
    ollamaResponseFormat,
  );
}

export async function requestOllamaTask(
  systemPrompt: string,
  userContent: string,
  format: object,
  configuration: { model?: string; baseUrl?: string; timeoutMs?: number } = {},
): Promise<OllamaChatResult> {
  const endpoint = getLocalOllamaUrl(configuration.baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    configuration.timeoutMs ?? getTimeoutMs(),
  );

  try {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: configuration.model ?? OLLAMA_MODEL,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
          format,
          stream: false,
          think: false,
          options: { temperature: 0 },
        }),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new OllamaError("The local Ollama request timed out.", "timeout");
      }
      throw new OllamaError(
        "Could not connect to Ollama at the configured local address.",
        "unavailable",
      );
    }

    if (!response.ok) {
      throw new OllamaError(
        `Ollama returned HTTP ${response.status}. Check that the local service and model are available.`,
        "upstream",
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (controller.signal.aborted) {
        throw new OllamaError("The local Ollama request timed out.", "timeout");
      }
      throw new OllamaError("Ollama returned an invalid API response.", "invalid_json");
    }

    if (
      typeof payload !== "object" ||
      payload === null ||
      !("message" in payload) ||
      typeof payload.message !== "object" ||
      payload.message === null ||
      !("content" in payload.message) ||
      typeof payload.message.content !== "string"
    ) {
      throw new OllamaError("Ollama returned an invalid chat response.", "upstream");
    }

    return {
      content: payload.message.content,
      doneReason:
        "done_reason" in payload && typeof payload.done_reason === "string"
          ? payload.done_reason
          : undefined,
    };
  } finally {
    clearTimeout(timeout);
  }
}
