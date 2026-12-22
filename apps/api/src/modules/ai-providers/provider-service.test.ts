import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialVault } from "../../security/credential-vault.js";
import { QaStore } from "../../storage/sqlite-store.js";
import {
  AiProviderError,
  DynamicAiProviderService,
  type JsonGenerationRequest,
} from "./provider-service.js";

const request: JsonGenerationRequest = {
  systemPrompt: "Return a JSON object.",
  userContent: "QA input",
  schemaName: "qa_result",
  schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
};

const encryptionKey = Buffer.alloc(32, 23).toString("base64");
const vault = new CredentialVault(() => encryptionKey);

function configureProvider(
  store: QaStore,
  provider: "ollama" | "openai" | "anthropic" | "openai-compatible",
  options: { apiKey?: string; model?: string; baseUrl?: string; cloudDataAuthorized?: boolean } = {},
) {
  const profile = {
    id: provider,
    provider,
    model: options.model ?? (provider === "ollama" ? "qwen3:4b" : "test-model"),
    baseUrl: options.baseUrl ?? (provider === "ollama" ? "http://127.0.0.1:11434" : provider === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.example.test/v1"),
    isDefault: true,
    connectionState: "connected" as const,
    hasApiKey: Boolean(options.apiKey),
    cloudDataAuthorized: options.cloudDataAuthorized ?? provider === "ollama",
    lastTestedAt: null,
  };
  store.saveAiProviderProfile(profile, options.apiKey ? vault.encrypt(options.apiKey) : undefined);
  return profile;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("dynamic AI providers", () => {
  it("uses the OpenAI v1 model-list endpoint with Bearer authentication by default", async () => {
    const store = new QaStore(":memory:");
    try {
      const profile = configureProvider(store, "openai", {
        model: "gpt-4o-mini",
        baseUrl: "",
        apiKey: "test-secret",
        cloudDataAuthorized: true,
      });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        data: [{ id: "gpt-4o-mini" }],
      }))));

      await expect(new DynamicAiProviderService(store, vault).testConnection(profile, "test-secret"))
        .resolves.toEqual(["gpt-4o-mini"]);
      const [url, init] = vi.mocked(fetch).mock.calls[0];
      expect(url).toBe("https://api.openai.com/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret");
    } finally {
      store.close();
    }
  });

  it("uses the saved Ollama model with local JSON mode and thinking disabled", async () => {
    const store = new QaStore(":memory:");
    try {
      configureProvider(store, "ollama");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        message: { content: '{"ok":true}' },
        done_reason: "stop",
      }))));
      const result = await new DynamicAiProviderService(store, vault).createClient().generateJson(request);
      expect(result).toEqual({ ok: true });
      const [url, init] = vi.mocked(fetch).mock.calls[0];
      expect(url).toBe("http://127.0.0.1:11434/api/chat");
      expect(JSON.parse(init?.body as string)).toMatchObject({
        model: "qwen3:4b",
        think: false,
        format: request.schema,
      });
    } finally {
      store.close();
    }
  });

  it("switches the common client to OpenAI structured JSON without leaking credentials", async () => {
    const store = new QaStore(":memory:");
    try {
      configureProvider(store, "openai", { apiKey: "test-secret", cloudDataAuthorized: true });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' } }],
      }))));
      const result = await new DynamicAiProviderService(store, vault).createClient().generateJson(request);
      const [url, init] = vi.mocked(fetch).mock.calls[0];
      expect(result).toEqual({ ok: true });
      expect(url).toBe("https://api.example.test/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret");
      expect(JSON.stringify(store.getAiProviderSettings())).not.toContain("test-secret");
      expect(JSON.stringify(store.getAiProviderSettings())).not.toContain("apiKey");
    } finally {
      store.close();
    }
  });

  it("uses Anthropic tool-based structured output", async () => {
    const store = new QaStore(":memory:");
    try {
      configureProvider(store, "anthropic", { apiKey: "anthropic-secret", cloudDataAuthorized: true });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        content: [{ type: "tool_use", name: "qa_result", input: { ok: true } }],
      }))));
      const result = await new DynamicAiProviderService(store, vault).createClient().generateJson(request);
      const init = vi.mocked(fetch).mock.calls[0][1];
      expect(result).toEqual({ ok: true });
      expect(new Headers(init?.headers).get("x-api-key")).toBe("anthropic-secret");
      expect(JSON.parse(init?.body as string).tool_choice).toEqual({ type: "tool", name: "qa_result" });
    } finally {
      store.close();
    }
  });

  it("supports JSON-object mode for compatible providers and rejects invalid JSON", async () => {
    const store = new QaStore(":memory:");
    try {
      configureProvider(store, "openai-compatible", { apiKey: "compat-secret", cloudDataAuthorized: true });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        choices: [{ message: { content: "not json" } }],
      }))));
      await expect(new DynamicAiProviderService(store, vault).createClient().generateJson(request))
        .rejects.toMatchObject({ code: "invalid_json" });
      const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string);
      expect(body.response_format).toEqual({ type: "json_object" });
    } finally {
      store.close();
    }
  });

  it("blocks cloud requirements without explicit authorization", () => {
    const store = new QaStore(":memory:");
    try {
      configureProvider(store, "openai", { apiKey: "secret", cloudDataAuthorized: false });
      expect(() => new DynamicAiProviderService(store, vault).createClient())
        .toThrow("company authorization");
    } finally {
      store.close();
    }
  });

  it("checks model availability and rejects invalid model names", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        data: [{ id: "another-model" }],
      }))));
      await expect(service.testConnection({
        id: "openai",
        provider: "openai",
        model: "missing-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "secret")).rejects.toBeInstanceOf(AiProviderError);
    } finally {
      store.close();
    }
  });

  it("reports invalid provider credentials without exposing secret values", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        error: { message: "Invalid API key: sensitive-key", code: "invalid_api_key" },
      }), { status: 401 })));
      const error = service.testConnection({
        id: "openai",
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "sensitive-key");
      await expect(error).rejects.toMatchObject({
        code: "invalid_credentials",
        upstreamStatus: 401,
        message: "Invalid API key: [redacted]",
      });
    } finally {
      store.close();
    }
  });

  it("preserves safe billing, unsupported-model, and temporary-server diagnostics", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      const profile = {
        id: "openai",
        provider: "openai" as const,
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested" as const,
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      };
      const cases = [
        {
          response: new Response(JSON.stringify({
            error: { message: "Account billing is disabled.", code: "billing_hard_limit_reached" },
          }), { status: 402 }),
          expected: { code: "billing", upstreamStatus: 402, retryable: false, message: "Account billing is disabled." },
        },
        {
          response: new Response(JSON.stringify({
            error: { message: "The requested model does not exist.", code: "model_not_found" },
          }), { status: 404 }),
          expected: { code: "invalid_model", upstreamStatus: 404, retryable: false, message: "The requested model does not exist." },
        },
        {
          response: new Response(JSON.stringify({
            error: { message: "The service is temporarily unavailable." },
          }), { status: 503 }),
          expected: { code: "temporary_server_error", upstreamStatus: 503, retryable: false, message: "The service is temporarily unavailable." },
        },
      ];

      for (const { response, expected } of cases) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
        await expect(service.testConnection(profile, "secret")).rejects.toMatchObject(expected);
        expect(vi.mocked(fetch)).toHaveBeenCalledOnce();
      }
    } finally {
      store.close();
    }
  });

  it("retries retryable rate limits with bounded exponential backoff", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      let attempts = 0;
      const fetchMock = vi.fn(async () => {
        attempts += 1;
        if (attempts < 3) {
          return new Response(JSON.stringify({
            error: { message: "Rate limit exceeded.", code: "rate_limit_exceeded" },
          }), { status: 429 });
        }
        return new Response(JSON.stringify({ data: [{ id: "test-model" }] }));
      });
      vi.useFakeTimers();
      vi.stubGlobal("fetch", fetchMock);
      const pending = service.testConnection({
        id: "openai",
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "secret");

      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(500);
      await expect(pending).resolves.toEqual(["test-model"]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      store.close();
    }
  });

  it("reports OpenAI network failures explicitly", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network detail")));
      await expect(service.testConnection({
        id: "openai",
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "secret")).rejects.toMatchObject({
        code: "network_error",
        diagnosticCode: "NETWORK_ERROR",
        provider: "openai",
        message: "A network error interrupted the OpenAI request. Check network access and try again.",
      });
    } finally {
      store.close();
    }
  });

  it.each([
    ["ECONNREFUSED", "connection_refused"],
    ["ENOTFOUND", "dns_error"],
    ["EAI_AGAIN", "dns_error"],
    ["CERT_HAS_EXPIRED", "tls_error"],
    ["ECONNRESET", "network_error"],
  ] as const)("classifies %s transport failures and logs only redacted diagnostics", async (causeCode, expectedCode) => {
    const store = new QaStore(":memory:");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const cause = Object.assign(new Error("connect failed to provider.example with sensitive-key"), { code: causeCode });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause })));
      const service = new DynamicAiProviderService(store, vault);
      const profile = {
        id: "openai",
        provider: "openai" as const,
        model: "test-model",
        baseUrl: "https://provider.example/v1",
        isDefault: false,
        connectionState: "not-tested" as const,
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      };

      await expect(service.testConnection(profile, "sensitive-key")).rejects.toMatchObject({
        code: expectedCode,
        diagnosticCode: causeCode,
        provider: "openai",
      });
      expect(log).toHaveBeenCalledWith("[ai-provider] transport failure", expect.objectContaining({
        provider: "openai",
        code: expectedCode,
        diagnosticCode: causeCode,
      }));
      expect(JSON.stringify(log.mock.calls)).not.toContain("sensitive-key");
      expect(JSON.stringify(log.mock.calls)).not.toContain("provider.example");
    } finally {
      store.close();
    }
  });

  it("explains billing and usage-quota errors without exposing provider response details", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      const fetchMock = vi.fn().mockResolvedValue(new Response(
        JSON.stringify({ error: { message: "OpenAI project has insufficient_quota.", code: "insufficient_quota" } }),
        { status: 429 },
      ));
      vi.stubGlobal("fetch", fetchMock);
      await expect(service.testConnection({
        id: "openai",
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "secret")).rejects.toMatchObject({
        code: "insufficient_quota",
        upstreamStatus: 429,
        retryable: false,
        message: "OpenAI project has insufficient_quota.",
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      store.close();
    }
  });

  it("rejects non-public custom provider endpoints before making a request", async () => {
    const store = new QaStore(":memory:");
    try {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(new DynamicAiProviderService(store, vault).testConnection({
        id: "openai-compatible",
        provider: "openai-compatible",
        model: "test-model",
        baseUrl: "https://127.0.0.1/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "secret")).rejects.toMatchObject({ code: "configuration" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("reports provider connection timeouts", async () => {
    const store = new QaStore(":memory:");
    try {
      const service = new DynamicAiProviderService(store, vault);
      vi.useFakeTimers();
      vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
      ));
      const pending = service.testConnection({
        id: "openai",
        provider: "openai",
        model: "test-model",
        baseUrl: "https://api.example.test/v1",
        isDefault: false,
        connectionState: "not-tested",
        hasApiKey: true,
        cloudDataAuthorized: true,
        lastTestedAt: null,
      }, "secret");
      const assertion = expect(pending).rejects.toMatchObject({
        code: "timeout",
        diagnosticCode: "REQUEST_TIMEOUT",
        provider: "openai",
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
    } finally {
      store.close();
    }
  });
});
