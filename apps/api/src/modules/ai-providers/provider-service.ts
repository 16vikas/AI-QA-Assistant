import { requestOllamaTask } from "../qa-review/ollama-client.js";
import { isIP } from "node:net";
import type { AiProviderKind, AiProviderProfile } from "@ai-qa-assistant/shared";
import { CredentialVault } from "../../security/credential-vault.js";
import { QaStore } from "../../storage/sqlite-store.js";

export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | "configuration"
      | "timeout"
      | "connection_refused"
      | "dns_error"
      | "tls_error"
      | "network_error"
      | "upstream"
      | "invalid_json"
      | "invalid_model"
      | "insufficient_quota"
      | "billing"
      | "rate_limit"
      | "invalid_credentials"
      | "temporary_server_error",
    readonly upstreamStatus?: number,
    readonly retryable = false,
    readonly diagnosticCode?: string,
    readonly provider?: AiProviderKind,
  ) {
    super(message);
    this.name = "AiProviderError";
  }
}

export interface JsonGenerationRequest {
  systemPrompt: string;
  userContent: string;
  schemaName: string;
  schema: object;
}

export interface AiProviderClient {
  generateJson(request: JsonGenerationRequest): Promise<unknown>;
}

const requestTimeoutMs = 120_000;
const defaultUrls: Record<AiProviderKind, string> = {
  ollama: "http://127.0.0.1:11434",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  "openai-compatible": "",
};

function providerUrl(profile: AiProviderProfile): URL {
  let url: URL;
  try {
    url = new URL(profile.baseUrl || defaultUrls[profile.provider]);
  } catch {
    throw new AiProviderError("Enter a valid provider base URL.", "configuration");
  }
  if (profile.provider === "ollama") {
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw new AiProviderError("Ollama must use a loopback URL.", "configuration");
    }
  } else if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    isUnsafeRemoteHost(url.hostname)
  ) {
    throw new AiProviderError("Cloud and compatible providers must use an HTTPS base URL without embedded credentials.", "configuration");
  }
  return url;
}

function isUnsafeRemoteHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    !host.includes(".")
  ) return true;
  if (isIP(host) === 4) {
    const [first, second] = host.split(".").map(Number);
    return first === 0 || first === 10 || first === 127 || first === 169 && second === 254 ||
      first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168 ||
      first === 100 && second >= 64 && second <= 127 ||
      first === 192 && second === 0 ||
      first === 198 && (second === 18 || second === 19) ||
      first >= 224;
  }
  if (isIP(host) === 6) {
    return host.startsWith("::ffff:") || host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") ||
      host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb");
  }
  return false;
}

function endpoint(base: URL, suffix: string): string {
  return `${base.toString().replace(/\/+$/, "")}/${suffix}`;
}

function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string") {
    throw new AiProviderError("The provider returned no JSON content.", "invalid_json");
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new AiProviderError("The provider returned invalid JSON.", "invalid_json");
  }
}

function modelList(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null || !("data" in payload || "models" in payload)) {
    throw new AiProviderError("The provider returned an invalid model list.", "upstream");
  }
  const collection = "data" in payload ? payload.data : payload.models;
  if (!Array.isArray(collection)) throw new AiProviderError("The provider returned an invalid model list.", "upstream");
  return collection.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    if ("id" in item && typeof item.id === "string") return [item.id];
    if ("name" in item && typeof item.name === "string") return [item.name];
    return [];
  });
}

interface NetworkDiagnostic {
  code: "timeout" | "connection_refused" | "dns_error" | "tls_error" | "network_error";
  diagnosticCode: string;
  errorName: string;
  message: string;
}

function inspectNetworkError(error: unknown): NetworkDiagnostic {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  const entries: Array<{ code: string; errorName: string; message: string }> = [];
  while (pending.length > 0 && seen.size < 12) {
    const current = pending.shift();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const code = typeof record.code === "string" ? record.code : "";
    const errorName = typeof record.name === "string" ? record.name : "Error";
    const message = typeof record.message === "string" ? record.message : "";
    entries.push({ code, errorName, message });
    if ("cause" in record) pending.push(record.cause);
    if ("errors" in record && Array.isArray(record.errors)) pending.push(...record.errors);
  }

  const details = entries.map((entry) => `${entry.code} ${entry.message}`).join(" ").toUpperCase();
  const diagnosticCode = entries.find((entry) => entry.code)?.code ?? "NETWORK_ERROR";
  const errorName = entries.find((entry) => entry.errorName !== "Error")?.errorName ?? "Error";
  const message = [...entries].reverse().map((entry) => entry.message).find(Boolean) ?? "";
  if (/ECONNREFUSED/.test(details)) {
    return { code: "connection_refused", diagnosticCode: "ECONNREFUSED", errorName, message };
  }
  if (/ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NONAME/.test(details)) {
    const code = diagnosticCode.startsWith("EAI_") || diagnosticCode === "ENOTFOUND" ? diagnosticCode : "DNS_ERROR";
    return { code: "dns_error", diagnosticCode: code, errorName, message };
  }
  if (/ERR_TLS|ERR_SSL|CERT_|CERTIFICATE|SELF_SIGNED/.test(details)) {
    return { code: "tls_error", diagnosticCode, errorName, message };
  }
  if (/ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT/.test(details)) {
    return { code: "timeout", diagnosticCode, errorName, message };
  }
  return { code: "network_error", diagnosticCode, errorName, message };
}

function safeDiagnosticMessage(message: string, url: string, apiKey: string | null): string {
  let safeMessage = message;
  if (apiKey) safeMessage = safeMessage.replaceAll(apiKey, "[redacted]");
  try {
    safeMessage = safeMessage.replaceAll(new URL(url).host, "[provider host]");
  } catch {
    safeMessage = "[network request failed]";
  }
  return safeMessage
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, 300);
}

function logTransportFailure(
  provider: AiProviderKind,
  failure: NetworkDiagnostic,
  url: string,
  apiKey: string | null,
): void {
  console.error("[ai-provider] transport failure", {
    provider,
    code: failure.code,
    diagnosticCode: failure.diagnosticCode,
    errorName: failure.errorName,
    detail: safeDiagnosticMessage(failure.message, url, apiKey),
  });
}

function transportError(
  provider: AiProviderKind,
  failure: NetworkDiagnostic,
  url: string,
  apiKey: string | null,
  timeoutMs: number,
): AiProviderError {
  logTransportFailure(provider, failure, url, apiKey);
  const providerName = provider === "openai" ? "OpenAI" : "AI provider";
  const message = failure.code === "connection_refused"
    ? `The ${providerName} endpoint refused the connection. Check the configured base URL and network access.`
    : failure.code === "dns_error"
      ? `DNS could not resolve the ${providerName} endpoint. Check the base URL and DNS/network access.`
      : failure.code === "tls_error"
        ? `A secure TLS connection to the ${providerName} endpoint could not be established. Check the network and certificate configuration.`
        : failure.code === "timeout"
          ? `${providerName} request timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`
          : `A network error interrupted the ${providerName} request. Check network access and try again.`;
  return new AiProviderError(message, failure.code, undefined, false, failure.diagnosticCode, provider);
}

async function fetchPayload(
  url: string,
  init: RequestInit,
  timeoutMs = 15_000,
  provider: AiProviderKind = "openai",
  apiKey: string | null = null,
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(url, { ...init, signal: controller.signal });
      } catch (requestError) {
        const diagnostic = inspectNetworkError(requestError);
        const failure: NetworkDiagnostic = controller.signal.aborted
          ? { ...diagnostic, code: "timeout", diagnosticCode: "REQUEST_TIMEOUT" }
          : diagnostic;
        throw transportError(provider, failure, url, apiKey, timeoutMs);
      }

      if (!response.ok) {
        const error = await providerResponseError(response, provider, apiKey, url);
        if (controller.signal.aborted) {
          throw transportError(provider, {
            code: "timeout",
            diagnosticCode: "REQUEST_TIMEOUT",
            errorName: "AbortError",
            message: "Timed out while reading the provider response.",
          }, url, apiKey, timeoutMs);
        }
        if (error.retryable && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
          continue;
        }
        throw error;
      }

      try {
        return await response.json() as unknown;
      } catch (responseError) {
        if (controller.signal.aborted) {
          throw transportError(provider, {
            code: "timeout",
            diagnosticCode: "REQUEST_TIMEOUT",
            errorName: "AbortError",
            message: "Timed out while reading the provider response.",
          }, url, apiKey, timeoutMs);
        }
        if (responseError instanceof SyntaxError) {
          throw new AiProviderError("The AI provider returned an invalid API response.", "invalid_json");
        }
        throw transportError(provider, inspectNetworkError(responseError), url, apiKey, timeoutMs);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

async function providerResponseError(
  response: Response,
  provider: AiProviderKind,
  apiKey: string | null,
  requestUrl: string,
): Promise<AiProviderError> {
  let upstreamCode = "";
  let upstreamType = "";
  let upstreamMessage = "";
  let responseBodyDiagnostic: NetworkDiagnostic | undefined;
  try {
    const payload = await response.json() as unknown;
    if (typeof payload === "object" && payload !== null && "error" in payload) {
      const error = payload.error;
      if (typeof error === "object" && error !== null) {
        if ("code" in error && typeof error.code === "string") upstreamCode = error.code;
        if ("type" in error && typeof error.type === "string") upstreamType = error.type;
        if ("message" in error && typeof error.message === "string") upstreamMessage = error.message;
      } else if (typeof error === "string") {
        upstreamMessage = error;
      }
    }
    if (!upstreamMessage && typeof payload === "object" && payload !== null && "message" in payload && typeof payload.message === "string") {
      upstreamMessage = payload.message;
    }
  } catch (bodyError) {
    if (!(bodyError instanceof SyntaxError)) {
      responseBodyDiagnostic = inspectNetworkError(bodyError);
      logTransportFailure(provider, responseBodyDiagnostic, requestUrl, apiKey);
    }
  }

  const normalized = `${upstreamCode} ${upstreamType} ${upstreamMessage}`.toLowerCase();
  const redactedMessage = apiKey ? upstreamMessage.replaceAll(apiKey, "[redacted]") : upstreamMessage;
  const safeMessage = redactedMessage
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, 500);
  const providerName = provider === "openai" ? "OpenAI" : "AI provider";
  const message = safeMessage || `${providerName} returned HTTP ${response.status}.`;

  let code: AiProviderError["code"] = "upstream";
  let retryable = false;
  if (response.status === 401 || normalized.includes("invalid_api_key")) {
    code = "invalid_credentials";
  } else if (normalized.includes("insufficient_quota") || normalized.includes("quota")) {
    code = "insufficient_quota";
  } else if (
    response.status === 402 ||
    normalized.includes("billing") ||
    normalized.includes("hard_limit")
  ) {
    code = "billing";
  } else if (
    normalized.includes("model_not_found") ||
    normalized.includes("unsupported model") ||
    normalized.includes("model does not exist")
  ) {
    code = "invalid_model";
  } else if (response.status === 429) {
    code = "rate_limit";
    retryable = true;
  } else if (response.status >= 500) {
    code = "temporary_server_error";
  }
  const upstreamDiagnosticCode = /^[a-zA-Z0-9._-]{1,80}$/.test(upstreamCode) ? upstreamCode : undefined;
  const diagnosticCode = upstreamDiagnosticCode ?? responseBodyDiagnostic?.diagnosticCode;
  console.error("[ai-provider] upstream HTTP error", {
    provider,
    status: response.status,
    code,
    retryable,
  });
  return new AiProviderError(message, code, response.status, retryable, diagnosticCode, provider);
}

function headers(profile: AiProviderProfile, apiKey: string | null): Record<string, string> {
  const result: Record<string, string> = { "Content-Type": "application/json" };
  if (profile.provider === "anthropic") {
    if (apiKey) result["x-api-key"] = apiKey;
    result["anthropic-version"] = "2023-06-01";
  } else if (apiKey) {
    result.Authorization = `Bearer ${apiKey}`;
  }
  return result;
}

function extractOpenAiContent(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || !("choices" in payload) || !Array.isArray(payload.choices)) {
    throw new AiProviderError("The OpenAI-compatible provider returned an invalid chat response.", "upstream");
  }
  const choice = payload.choices[0];
  if (typeof choice !== "object" || choice === null || !("message" in choice) || typeof choice.message !== "object" || choice.message === null) {
    throw new AiProviderError("The OpenAI-compatible provider returned an empty chat response.", "upstream");
  }
  const message = choice.message;
  if ("parsed" in message && message.parsed !== undefined) return message.parsed;
  if (!("content" in message)) throw new AiProviderError("The provider returned no JSON content.", "invalid_json");
  return parseJsonText(message.content);
}

export class DynamicAiProviderService {
  constructor(
    private readonly store: QaStore,
    private readonly vault = new CredentialVault(),
  ) {}

  createClient(): AiProviderClient {
    const settings = this.store.getAiProviderSettings();
    const profile = this.store.getAiProviderProfile(settings.defaultProviderId);
    if (!profile) throw new AiProviderError("The default AI provider is not configured.", "configuration");
    if (profile.provider !== "ollama" && !profile.cloudDataAuthorized) {
      throw new AiProviderError("Cloud AI is disabled until company authorization to send requirements is confirmed in AI settings.", "configuration");
    }
    if (profile.provider !== "ollama" && profile.connectionState !== "connected") {
      throw new AiProviderError("Test the selected cloud provider connection before using it.", "configuration");
    }
    const encrypted = this.store.getSecret(`ai:${profile.id}`);
    const apiKey = encrypted ? this.vault.decrypt(encrypted) : null;
    if (profile.provider !== "ollama" && !apiKey) {
      throw new AiProviderError("Configure an API key for the selected AI provider.", "configuration");
    }

    return {
      generateJson: async (request) => this.generate(profile, apiKey, request),
    };
  }

  async testConnection(profile: AiProviderProfile, apiKey: string | null): Promise<string[]> {
    const base = providerUrl(profile);
    if (profile.provider === "ollama") {
      const payload = await fetchPayload(endpoint(base, "api/tags"), { headers: headers(profile, null) }, 15_000, profile.provider);
      const models = modelList(payload);
      if (!models.includes(profile.model)) throw new AiProviderError("The selected Ollama model is not available locally.", "invalid_model");
      return models;
    }
    if (!apiKey) throw new AiProviderError("An API key is required for this provider.", "configuration");
    const path = profile.provider === "anthropic" ? "models?limit=100" : "models";
    const payload = await fetchPayload(endpoint(base, path), { headers: headers(profile, apiKey) }, 15_000, profile.provider, apiKey);
    const models = modelList(payload);
    if (!models.includes(profile.model)) throw new AiProviderError("The selected model is not available to these credentials.", "invalid_model");
    return models;
  }

  private async generate(
    profile: AiProviderProfile,
    apiKey: string | null,
    request: JsonGenerationRequest,
  ): Promise<unknown> {
    const base = providerUrl(profile);
    if (profile.provider === "ollama") {
      const response = await requestOllamaTask(
        request.systemPrompt,
        request.userContent,
        request.schema,
        { model: profile.model, baseUrl: base.toString(), timeoutMs: requestTimeoutMs },
      );
      return parseJsonText(response.content);
    }

    const requestHeaders = headers(profile, apiKey);
    if (profile.provider === "anthropic") {
      const payload = await fetchPayload(endpoint(base, "messages"), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          model: profile.model,
          max_tokens: 8192,
          system: request.systemPrompt,
          messages: [{ role: "user", content: request.userContent }],
          tools: [{ name: request.schemaName, description: "Return the structured QA result.", input_schema: request.schema }],
          tool_choice: { type: "tool", name: request.schemaName },
        }),
      }, requestTimeoutMs, profile.provider, apiKey);
      if (typeof payload !== "object" || payload === null || !("content" in payload) || !Array.isArray(payload.content)) {
        throw new AiProviderError("Anthropic returned an invalid structured response.", "upstream");
      }
      const toolUse = payload.content.find((block) =>
        typeof block === "object" && block !== null && "type" in block && block.type === "tool_use" && "input" in block,
      );
      if (toolUse && typeof toolUse === "object" && "input" in toolUse) return toolUse.input;
      throw new AiProviderError("Anthropic did not return the required structured output.", "invalid_json");
    }

    const responseFormat = profile.provider === "openai"
      ? { type: "json_schema", json_schema: { name: request.schemaName, strict: true, schema: request.schema } }
      : { type: "json_object" };
    const payload = await fetchPayload(endpoint(base, "chat/completions"), {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({
        model: profile.model,
        messages: [
          { role: "system", content: `${request.systemPrompt}\nReturn a JSON object matching this schema: ${JSON.stringify(request.schema)}` },
          { role: "user", content: request.userContent },
        ],
        response_format: responseFormat,
        temperature: 0,
      }),
    }, requestTimeoutMs, profile.provider, apiKey);
    return extractOpenAiContent(payload);
  }
}

export function defaultProviderUrl(provider: AiProviderKind): string {
  return defaultUrls[provider];
}
