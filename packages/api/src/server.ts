import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { validateMissionInput, type CreateMissionInput, type JsonValue } from "../../db/src/types.js";
import type { MissionRepository } from "../../db/src/repository.js";
import { ModelRegistry, ModelRouter, registerOpenRouterFreeModel, type ModelGenerateRequest } from "../../intelligence/src/index.js";

export interface AuthenticatedPrincipal {
  userId: string;
}

export interface NexusApiOptions {
  repository: Pick<MissionRepository, "createMission" | "getMission" | "requestApproval" | "decideApproval" | "cancelMission">;
  /** Must validate the bearer token with a trusted identity provider. */
  authenticate(request: IncomingMessage): Promise<AuthenticatedPrincipal | null>;
  /** Optional dependency check for readiness; never expose its error to clients. */
  readiness?: () => Promise<void>;
  maxBodyBytes?: number;
  /** Optional injected router for tests or explicitly configured server runtimes. */
  modelRouter?: Pick<ModelRouter, "select" | "generate">;
  /** Per-process chat quota. Use a shared limiter for multi-instance deployments. */
  maxChatRequestsPerMinute?: number;
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer"
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      const error = new Error("Request body exceeds the configured size limit.");
      error.name = "PayloadTooLargeError";
      throw error;
    }
    chunks.push(buffer);
  }
  if (size === 0) throw new TypeError("A JSON request body is required.");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new TypeError("Request body must contain valid JSON.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChatBody(value: unknown): ModelGenerateRequest {
  if (!isRecord(value)) throw new TypeError("Chat request must be a JSON object.");
  const allowed = new Set(["messages", "temperature", "maxOutputTokens"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported chat field: ${key}.`);
  }
  if (!Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > 20) {
    throw new TypeError("messages must contain between 1 and 20 messages.");
  }
  let totalCharacters = 0;
  const messages = value.messages.map((item, index) => {
    if (!isRecord(item) || Object.keys(item).some(key => !["role", "content"].includes(key))) {
      throw new TypeError(`messages[${index}] must contain only role and content.`);
    }
    if (!["system", "user", "assistant"].includes(String(item.role))) {
      throw new TypeError(`messages[${index}].role is invalid.`);
    }
    if (typeof item.content !== "string" || !item.content.trim() || item.content.length > 12_000) {
      throw new TypeError(`messages[${index}].content must be a non-empty string up to 12000 characters.`);
    }
    totalCharacters += item.content.length;
    return { role: item.role as "system" | "user" | "assistant", content: item.content };
  });
  if (totalCharacters > 32_000) throw new TypeError("Combined message content exceeds 32000 characters.");
  if (value.temperature !== undefined &&
      (typeof value.temperature !== "number" || !Number.isFinite(value.temperature) || value.temperature < 0 || value.temperature > 2)) {
    throw new TypeError("temperature must be a number between 0 and 2.");
  }
  if (value.maxOutputTokens !== undefined &&
      (!Number.isInteger(value.maxOutputTokens) || (value.maxOutputTokens as number) < 1 || (value.maxOutputTokens as number) > 2048)) {
    throw new TypeError("maxOutputTokens must be an integer between 1 and 2048.");
  }
  return {
    messages,
    ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
    ...(typeof value.maxOutputTokens === "number" ? { maxOutputTokens: value.maxOutputTokens } : {})
  };
}

function createEnvironmentModelRouter(): ModelRouter | undefined {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) return undefined;
  const registry = new ModelRegistry();
  registerOpenRouterFreeModel(registry, {
    options: { apiKey },
    model: {
      providerId: "openrouter",
      modelId: "nvidia/nemotron-3.5-lightning:free",
      displayName: "NVIDIA Nemotron 3.5 Lightning (OpenRouter free endpoint)",
      capabilities: ["chat", "reasoning", "coding"],
      costTier: "free",
      enabled: true
    }
  });
  return new ModelRouter(registry);
}

function parseMissionBody(value: unknown, userId: string): CreateMissionInput {
  if (!isRecord(value)) throw new TypeError("Mission request must be a JSON object.");
  const allowed = new Set(["goal", "metadata", "tasks"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported mission field: ${key}.`);
  }
  if (typeof value.goal !== "string") throw new TypeError("goal must be a string.");
  if (!Array.isArray(value.tasks)) throw new TypeError("tasks must be an array.");
  const tasks = value.tasks.map((item, index) => {
    if (!isRecord(item)) throw new TypeError(`tasks[${index}] must be an object.`);
    const requiredStrings = ["key", "title", "taskType"];
    for (const field of requiredStrings) {
      if (typeof item[field] !== "string") throw new TypeError(`tasks[${index}].${field} must be a string.`);
    }
    if (!isRecord(item.payload ?? {})) throw new TypeError(`tasks[${index}].payload must be an object.`);
    const dependsOn = item.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || !dependsOn.every((dependency: unknown) => typeof dependency === "string")) {
      throw new TypeError(`tasks[${index}].dependsOn must be an array of strings.`);
    }
    if (typeof (item.requiresApproval ?? false) !== "boolean") {
      throw new TypeError(`tasks[${index}].requiresApproval must be a boolean.`);
    }
    if (!Number.isInteger(item.maxAttempts ?? 3)) {
      throw new TypeError(`tasks[${index}].maxAttempts must be an integer.`);
    }
    const allowedTaskFields = new Set(["key", "title", "taskType", "payload", "dependsOn", "requiresApproval", "maxAttempts"]);
    for (const key of Object.keys(item)) {
      if (!allowedTaskFields.has(key)) throw new TypeError(`Unsupported task field: ${key}.`);
    }
    return {
      key: item.key as string,
      title: item.title as string,
      taskType: item.taskType as string,
      payload: (item.payload ?? {}) as Record<string, JsonValue>,
      dependsOn: dependsOn as string[],
      requiresApproval: (item.requiresApproval ?? false) as boolean,
      maxAttempts: (item.maxAttempts ?? 3) as number
    };
  });
  const metadata = value.metadata ?? {};
  if (!isRecord(metadata)) throw new TypeError("metadata must be an object.");
  const input: CreateMissionInput = {
    userId,
    goal: value.goal,
    metadata: metadata as Record<string, JsonValue>,
    tasks
  };
  validateMissionInput(input);
  return input;
}

export function createNexusApiServer(options: NexusApiOptions): Server {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 1024 * 1024) {
    throw new TypeError("maxBodyBytes must be an integer between 1024 and 1048576.");
  }

  const maxChatRequestsPerMinute = options.maxChatRequestsPerMinute ?? 10;
  if (!Number.isInteger(maxChatRequestsPerMinute) || maxChatRequestsPerMinute < 1 || maxChatRequestsPerMinute > 120) {
    throw new TypeError("maxChatRequestsPerMinute must be an integer between 1 and 120.");
  }
  const chatWindows = new Map<string, { startedAt: number; count: number }>();
  const modelRouter = options.modelRouter ?? createEnvironmentModelRouter();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://nexus.internal");
    if (request.method === "GET" && url.pathname === "/healthz") {
      send(response, 200, { status: "ok" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/readyz") {
      try {
        await options.readiness?.();
        send(response, 200, { status: "ready" });
      } catch {
        send(response, 503, { error: "service_unavailable" });
      }
      return;
    }

    let principal: AuthenticatedPrincipal | null;
    try {
      principal = await options.authenticate(request);
    } catch {
      send(response, 503, { error: "authentication_unavailable" });
      return;
    }
    if (!principal || !principal.userId.trim()) {
      send(response, 401, { error: "unauthorized" });
      return;
    }

    try {
      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        const now = Date.now();
        const previous = chatWindows.get(principal.userId);
        if (!previous || now - previous.startedAt >= 60_000) {
          chatWindows.set(principal.userId, { startedAt: now, count: 1 });
        } else if (previous.count >= maxChatRequestsPerMinute) {
          response.setHeader("retry-after", String(Math.max(1, Math.ceil((60_000 - (now - previous.startedAt)) / 1000))));
          send(response, 429, { error: "chat_rate_limit_exceeded" });
          return;
        } else {
          previous.count += 1;
        }
        if (chatWindows.size > 10_000) {
          for (const [userId, window] of chatWindows) {
            if (now - window.startedAt >= 60_000) chatWindows.delete(userId);
          }
        }
        const body = parseChatBody(await readJson(request, maxBodyBytes));
        if (!modelRouter) {
          send(response, 503, { error: "model_provider_not_configured" });
          return;
        }
        let selected;
        try {
          selected = modelRouter.select({
            requiredCapabilities: ["chat"],
            preferredProviderIds: ["openrouter"],
            maxCostTier: "free"
          });
        } catch {
          send(response, 503, { error: "model_provider_unavailable" });
          return;
        }
        if (selected.providerId !== "openrouter" || !selected.modelId.endsWith(":free")) {
          send(response, 503, { error: "free_model_unavailable" });
          return;
        }
        const generationController = new AbortController();
        const abortGeneration = () => generationController.abort(new Error("Client disconnected."));
        const onResponseClose = () => {
          if (!response.writableEnded) abortGeneration();
        };
        request.once("aborted", abortGeneration);
        response.once("close", onResponseClose);
        try {
          const result = await modelRouter.generate({
            requiredCapabilities: ["chat"],
            preferredProviderIds: ["openrouter"],
            maxCostTier: "free"
          }, { ...body, signal: generationController.signal });
          if (!response.destroyed && !response.writableEnded) {
            send(response, 200, {
              providerId: result.providerId,
              modelId: result.modelId,
              text: result.text,
              finishReason: result.finishReason,
              ...(result.usage ? { usage: result.usage } : {})
            });
          }
        } catch {
          if (!response.destroyed && !response.writableEnded) {
            send(response, 502, { error: "model_provider_request_failed" });
          }
        } finally {
          request.removeListener("aborted", abortGeneration);
          response.removeListener("close", onResponseClose);
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/missions") {
        const body = await readJson(request, maxBodyBytes);
        const input = parseMissionBody(body, principal.userId);
        const aggregate = await options.repository.createMission(input);
        send(response, 201, aggregate);
        return;
      }

      const approvalRequest = request.method === "POST" ? /^\/v1\/missions\/([0-9a-fA-F-]{36})\/tasks\/([0-9a-fA-F-]{36})\/approvals$/.exec(url.pathname) : null;
      if (approvalRequest) {
        let expiresAt: string | undefined;
        if (request.headers["content-length"] !== "0" || request.headers["transfer-encoding"]) {
          const body = await readJson(request, maxBodyBytes);
          if (!isRecord(body) || Object.keys(body).some(key => key !== "expiresAt")) throw new TypeError("Approval request may contain only expiresAt.");
          if (body.expiresAt !== undefined) {
            if (typeof body.expiresAt !== "string" || Number.isNaN(Date.parse(body.expiresAt))) throw new TypeError("expiresAt must be a valid date-time string.");
            expiresAt = body.expiresAt;
          }
        }
        const approval = await options.repository.requestApproval({ missionId: approvalRequest[1]!, taskId: approvalRequest[2]!, userId: principal.userId, ...(expiresAt ? { expiresAt } : {}) });
        send(response, 201, approval);
        return;
      }

      const approvalDecision = request.method === "POST" ? /^\/v1\/approvals\/([0-9a-fA-F-]{36})\/decision$/.exec(url.pathname) : null;
      if (approvalDecision) {
        const body = await readJson(request, maxBodyBytes);
        if (!isRecord(body) || !["approved", "rejected"].includes(String(body.decision)) || Object.keys(body).some(key => !["decision", "reason"].includes(key)) || (body.reason !== undefined && typeof body.reason !== "string")) throw new TypeError("Decision must be approved or rejected and may include a reason.");
        const approval = await options.repository.decideApproval({ approvalId: approvalDecision[1]!, userId: principal.userId, decision: body.decision as "approved" | "rejected", expectedStatus: "pending", ...(typeof body.reason === "string" ? { reason: body.reason } : {}) });
        send(response, 200, approval);
        return;
      }

      const cancellation = request.method === "DELETE" ? /^\/v1\/missions\/([0-9a-fA-F-]{36})$/.exec(url.pathname) : null;
      if (cancellation) {
        const mission = await options.repository.cancelMission({ missionId: cancellation[1]!, userId: principal.userId });
        send(response, 200, { mission });
        return;
      }

      const match = request.method === "GET" ? /^\/v1\/missions\/([0-9a-fA-F-]{36})$/.exec(url.pathname) : null;
      if (match) {
        const aggregate = await options.repository.getMission(match[1]!, principal.userId);
        if (!aggregate) {
          send(response, 404, { error: "not_found" });
          return;
        }
        send(response, 200, aggregate);
        return;
      }

      send(response, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof Error && error.name === "PayloadTooLargeError") {
        send(response, 413, { error: "payload_too_large" });
      } else if (error instanceof TypeError) {
        send(response, 400, { error: "invalid_request", message: error.message });
      } else if (error instanceof Error && /conflict|rejected:/.test(error.message)) {
        send(response, 409, { error: "conflict" });
      } else {
        send(response, 500, { error: "internal_error" });
      }
    }
  });

  server.requestTimeout = 45_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
