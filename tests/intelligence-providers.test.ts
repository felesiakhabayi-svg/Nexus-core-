import { describe, expect, it, vi } from "vitest";
import type { ModelDescriptor, ModelGenerateRequest } from "../packages/intelligence/src/index.js";
import { GeminiProvider } from "../packages/intelligence/src/providers/gemini.js";
import { NvidiaNimProvider } from "../packages/intelligence/src/providers/nvidia-nim.js";
import { registerNvidiaAndGemini } from "../packages/intelligence/src/providers/register.js";
import { ModelRegistry, ModelRouter } from "../packages/intelligence/src/index.js";

const nvidiaModel: ModelDescriptor = {
  providerId: "nvidia",
  modelId: "nvidia/test-model",
  displayName: "NVIDIA test",
  capabilities: ["chat", "reasoning"],
  costTier: "unknown",
  enabled: true
};
const geminiModel: ModelDescriptor = {
  providerId: "google",
  modelId: "gemini-test",
  displayName: "Gemini test",
  capabilities: ["chat", "reasoning"],
  costTier: "unknown",
  enabled: true
};
const request: ModelGenerateRequest = {
  messages: [
    { role: "system", content: "Be concise." },
    { role: "user", content: "Hello" }
  ],
  temperature: 0.2,
  maxOutputTokens: 128
};

describe("NVIDIA NIM adapter", () => {
  it("sends OpenAI-compatible chat requests and maps usage", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer nvidia-secret");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe(nvidiaModel.modelId);
      expect(body.max_tokens).toBe(128);
      return new Response(JSON.stringify({
        id: "req-nv-1",
        choices: [{ message: { role: "assistant", content: "Hello from NIM" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const result = await new NvidiaNimProvider({ apiKey: "nvidia-secret", fetch: fetchMock }).generate(nvidiaModel, request);
    expect(result.text).toBe("Hello from NIM");
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 4, totalTokens: 11 });
    expect(result.providerRequestId).toBe("req-nv-1");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects a model belonging to another provider", async () => {
    await expect(new NvidiaNimProvider({ apiKey: "x" }).generate(geminiModel, request))
      .rejects.toThrow("another provider");
  });
});

describe("Gemini adapter", () => {
  it("maps system instructions, conversation roles and usage metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toContain("/models/gemini-test:generateContent");
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("google-secret");
      const body = JSON.parse(String(init?.body)) as {
        systemInstruction: { parts: Array<{ text: string }> };
        contents: Array<{ role: string; parts: Array<{ text: string }> }>;
        generationConfig: { maxOutputTokens: number };
      };
      expect(body.systemInstruction.parts[0]?.text).toBe("Be concise.");
      expect(body.contents[0]?.role).toBe("user");
      expect(body.generationConfig.maxOutputTokens).toBe(128);
      return new Response(JSON.stringify({
        candidates: [{
          content: { role: "model", parts: [{ text: "Hello " }, { text: "from Gemini" }] },
          finishReason: "STOP"
        }],
        usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 5, totalTokenCount: 11 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const result = await new GeminiProvider({ apiKey: "google-secret", fetch: fetchMock }).generate(geminiModel, request);
    expect(result.text).toBe("Hello from Gemini");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ inputTokens: 6, outputTokens: 5, totalTokens: 11 });
  });

  it("rejects requests containing no user or assistant message", async () => {
    const systemOnly = { messages: [{ role: "system", content: "Only system" }] } as ModelGenerateRequest;
    await expect(new GeminiProvider({ apiKey: "x" }).generate(geminiModel, systemOnly))
      .rejects.toThrow("at least one user or assistant");
  });
});

describe("provider transport security", () => {
  it("requires a non-empty API key", () => {
    expect(() => new GeminiProvider({ apiKey: " " })).toThrow("API key is required");
    expect(() => new NvidiaNimProvider({ apiKey: "" })).toThrow("API key is required");
  });

  it("does not expose provider error response bodies", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response("sensitive provider diagnostic", { status: 401 })
    );
    const provider = new NvidiaNimProvider({ apiKey: "secret", fetch: fetchMock });
    await expect(provider.generate(nvidiaModel, request)).rejects.toThrow("HTTP 401");
    await expect(provider.generate(nvidiaModel, request)).rejects.not.toThrow("sensitive provider diagnostic");
  });

  it("forwards caller cancellation to the HTTP request", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const controller = new AbortController();
    const provider = new GeminiProvider({ apiKey: "secret", fetch: fetchMock });
    const pending = provider.generate(geminiModel, { ...request, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("cancelled");
  });
});


describe("combined NVIDIA and Gemini registration", () => {
  it("registers both providers and routes to either configured model", () => {
    const registry = new ModelRegistry();
    registerNvidiaAndGemini(registry, {
      nvidia: { options: { apiKey: "nvidia-test-key" }, model: nvidiaModel },
      gemini: { options: { apiKey: "gemini-test-key" }, model: geminiModel }
    });
    expect(registry.listModels().map(model => model.providerId).sort()).toEqual(["google", "nvidia"]);
    const router = new ModelRouter(registry);
    expect(router.select({ preferredProviderIds: ["nvidia"] }).providerId).toBe("nvidia");
    expect(router.select({ preferredProviderIds: ["google"] }).providerId).toBe("google");
  });

  it("rejects duplicate registration without replacing existing providers", () => {
    const registry = new ModelRegistry();
    const config = {
      nvidia: { options: { apiKey: "nvidia-test-key" }, model: nvidiaModel },
      gemini: { options: { apiKey: "gemini-test-key" }, model: geminiModel }
    };
    registerNvidiaAndGemini(registry, config);
    expect(() => registerNvidiaAndGemini(registry, config)).toThrow("already registered");
    expect(registry.listModels()).toHaveLength(2);
  });
});
