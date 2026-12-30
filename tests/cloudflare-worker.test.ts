import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type NexusWorkerEnv } from "../apps/worker/src/index.js";

const env: NexusWorkerEnv = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "test-anon-key",
  OPENROUTER_API_KEY: "test-openrouter-key"
};

afterEach(() => vi.unstubAllGlobals());

describe("NEXUS Cloudflare model gateway", () => {
  it("exposes a liveness check without secrets", async () => {
    const response = await worker.fetch(new Request("https://nexus.test/healthz"), {} as NexusWorkerEnv);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("rejects chat without a verified Supabase bearer token", async () => {
    const response = await worker.fetch(new Request("https://nexus.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] })
    }), env);
    expect(response.status).toBe(401);
  });

  it("selects an explicitly requested model from a multi-model free catalog", async () => {
    const calls: { url: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/v1/user")) {
        return new Response(JSON.stringify({ id: "11111111-1111-4111-8111-111111111111" }), { status: 200 });
      }
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ url, ...(body ? { body } : {}) });
      return new Response(JSON.stringify({
        id: "test-response",
        choices: [{ message: { role: "assistant", content: "NEXUS model response" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    const envWithModels: NexusWorkerEnv = {
      ...env,
      NEXUS_MODEL_CATALOG: JSON.stringify([
        { modelId: "nvidia/nemotron-3.5-lightning:free", displayName: "Nemotron", capabilities: ["chat", "reasoning"] },
        { modelId: "qwen/qwen3-coder:free", displayName: "Qwen", capabilities: ["chat", "coding"] }
      ])
    };
    const response = await worker.fetch(new Request("https://nexus.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer valid-test-access-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "qwen/qwen3-coder:free",
        messages: [{ role: "user", content: "Write a small TypeScript function." }]
      })
    }), envWithModels);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      providerId: "openrouter",
      modelId: "qwen/qwen3-coder:free",
      text: "NEXUS model response",
      finishReason: "stop",
      usage: { inputTokens: 8, outputTokens: 5, totalTokens: 13 }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body?.model).toBe("qwen/qwen3-coder:free");
  });

  it("refuses paid model IDs in the free-only catalog", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ id: "11111111-1111-4111-8111-111111111111" }), { status: 200 })
    ));
    const response = await worker.fetch(new Request("https://nexus.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer valid-test-access-token", "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] })
    }), {
      ...env,
      NEXUS_MODEL_CATALOG: JSON.stringify([{ modelId: "openai/gpt-example", capabilities: ["chat"] }])
    });
    expect(response.status).toBe(400);
  });
});
