import { ModelRegistry, ModelRouter, OpenRouterProvider, type ModelCapability, type ModelDescriptor } from "../../../packages/intelligence/src/index.js";

export interface NexusWorkerEnv {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  OPENROUTER_API_KEY: string;
  NEXUS_MODEL_CATALOG?: string;
  ALLOWED_ORIGIN?: string;
}

const DEFAULT_MODELS: ModelDescriptor[] = [{
  providerId: "openrouter",
  modelId: "nvidia/nemotron-3.5-lightning:free",
  displayName: "NVIDIA Nemotron 3.5 Lightning",
  capabilities: ["chat", "reasoning", "coding"],
  costTier: "free",
  enabled: true
}];
const CAPABILITIES = new Set<ModelCapability>(["chat", "reasoning", "coding", "vision", "embeddings", "tool_calling", "structured_output"]);

function reply(status: number, body: unknown, origin?: string): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  });
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-headers", "authorization, content-type");
    headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
    headers.set("vary", "Origin");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function catalog(raw?: string): ModelDescriptor[] {
  if (!raw?.trim()) return DEFAULT_MODELS;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new TypeError("NEXUS_MODEL_CATALOG must be valid JSON."); }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 30) {
    throw new TypeError("NEXUS_MODEL_CATALOG must contain 1 to 30 models.");
  }
  const ids = new Set<string>();
  return parsed.map((value, index) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`Invalid model entry ${index}.`);
    const item = value as Record<string, unknown>;
    if (typeof item.modelId !== "string" || !item.modelId.trim().endsWith(":free") || item.modelId.length > 200) {
      throw new TypeError(`Model entry ${index} must have an OpenRouter :free model ID.`);
    }
    if (ids.has(item.modelId)) throw new TypeError("Duplicate model ID in catalog.");
    ids.add(item.modelId);
    const capabilities = Array.isArray(item.capabilities)
      ? item.capabilities.filter((x): x is ModelCapability => typeof x === "string" && CAPABILITIES.has(x as ModelCapability))
      : [];
    if (!capabilities.includes("chat")) capabilities.push("chat");
    return {
      providerId: "openrouter",
      modelId: item.modelId,
      displayName: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim().slice(0, 120) : item.modelId,
      capabilities: [...new Set(capabilities)],
      costTier: "free",
      enabled: true
    };
  });
}

function router(env: NexusWorkerEnv): ModelRouter {
  if (!env.OPENROUTER_API_KEY?.trim()) throw new Error("OpenRouter secret is missing.");
  const registry = new ModelRegistry();
  registry.registerProvider(new OpenRouterProvider({
    apiKey: env.OPENROUTER_API_KEY,
    freeOnly: true,
    timeoutMs: 30_000,
    appName: "NEXUS CORE"
  }));
  for (const model of catalog(env.NEXUS_MODEL_CATALOG)) registry.registerModel(model);
  return new ModelRouter(registry);
}

async function authenticate(request: Request, env: NexusWorkerEnv): Promise<boolean> {
  const header = request.headers.get("authorization");
  const match = header && header.length <= 8300 ? /^Bearer ([A-Za-z0-9._~-]+)$/.exec(header) : null;
  if (!match) return false;
  const base = new URL(env.SUPABASE_URL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("Invalid Supabase URL.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(new URL("/auth/v1/user", base), {
      headers: { apikey: env.SUPABASE_ANON_KEY, authorization: `Bearer ${match[1]}`, accept: "application/json" },
      signal: controller.signal
    });
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok) throw new Error("Supabase Auth unavailable.");
    const user: unknown = await response.json();
    return typeof user === "object" && user !== null && "id" in user &&
      typeof user.id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(user.id);
  } finally { clearTimeout(timer); }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > 65536) throw new RangeError("Body too large.");
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 65536) throw new RangeError("Body too large.");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new TypeError("Body must be valid JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new TypeError("Body must be an object.");
  return parsed as Record<string, unknown>;
}

async function handle(request: Request, env: NexusWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/healthz") return reply(200, { status: "ok" });
  if (request.method === "GET" && url.pathname === "/readyz") {
    const ready = Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.OPENROUTER_API_KEY);
    return reply(ready ? 200 : 503, { status: ready ? "ready" : "configuration_required" });
  }
  if (url.pathname !== "/v1/chat/completions") return reply(404, { error: "not_found" });
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" });
  const origin = request.headers.get("origin") ?? undefined;
  if (origin && (!env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN)) return reply(403, { error: "origin_not_allowed" });

  try {
    if (!await authenticate(request, env)) return reply(401, { error: "unauthorized" }, origin);
  } catch { return reply(503, { error: "authentication_unavailable" }, origin); }

  try {
    const body = await readJson(request);
    const allowed = new Set(["messages", "model", "temperature", "maxOutputTokens"]);
    if (Object.keys(body).some(key => !allowed.has(key))) throw new TypeError("Unsupported request field.");
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 20) {
      throw new TypeError("messages must contain 1 to 20 messages.");
    }
    let total = 0;
    const messages = body.messages.map((value, index) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`Invalid message ${index}.`);
      const item = value as Record<string, unknown>;
      if (Object.keys(item).some(key => !["role", "content"].includes(key)) ||
          !["system", "user", "assistant"].includes(String(item.role)) ||
          typeof item.content !== "string" || !item.content.trim() || item.content.length > 12000) {
        throw new TypeError(`Invalid message ${index}.`);
      }
      total += item.content.length;
      return { role: item.role as "system" | "user" | "assistant", content: item.content };
    });
    if (total > 32000) throw new TypeError("Combined message content exceeds 32000 characters.");
    if (body.temperature !== undefined && (typeof body.temperature !== "number" || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) {
      throw new TypeError("temperature must be between 0 and 2.");
    }
    if (body.maxOutputTokens !== undefined && (!Number.isInteger(body.maxOutputTokens) || (body.maxOutputTokens as number) < 1 || (body.maxOutputTokens as number) > 2048)) {
      throw new TypeError("maxOutputTokens must be an integer between 1 and 2048.");
    }
    if (body.model !== undefined && (typeof body.model !== "string" || body.model.length > 200)) throw new TypeError("model must be a model ID.");

    const modelRouter = router(env);
    const selection = {
      requiredCapabilities: ["chat"] as const,
      preferredProviderIds: ["openrouter"],
      maxCostTier: "free" as const,
      ...(typeof body.model === "string" ? { modelId: body.model } : {})
    };
    const result = await modelRouter.generate(selection, {
      messages,
      ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
      ...(typeof body.maxOutputTokens === "number" ? { maxOutputTokens: body.maxOutputTokens } : {})
    });
    return reply(200, {
      providerId: result.providerId,
      modelId: result.modelId,
      text: result.text,
      finishReason: result.finishReason,
      ...(result.usage ? { usage: result.usage } : {})
    }, origin);
  } catch (error) {
    if (error instanceof RangeError) return reply(413, { error: "payload_too_large" }, origin);
    if (error instanceof TypeError) return reply(400, { error: "invalid_request", message: error.message }, origin);
    if (error instanceof Error && error.message.includes("No enabled model")) return reply(400, { error: "model_not_available" }, origin);
    return reply(502, { error: "model_request_failed" }, origin);
  }
}

export default {
  async fetch(request: Request, env: NexusWorkerEnv): Promise<Response> {
    if (request.method === "OPTIONS") {
      const origin = request.headers.get("origin");
      if (!origin || (env.ALLOWED_ORIGIN && origin !== env.ALLOWED_ORIGIN)) return reply(403, { error: "origin_not_allowed" });
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-max-age": "600",
        vary: "Origin"
      } });
    }
    return handle(request, env);
  }
};
