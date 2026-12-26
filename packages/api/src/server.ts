import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { validateMissionInput, type CreateMissionInput, type JsonValue } from "../../db/src/types.js";
import type { MissionRepository } from "../../db/src/repository.js";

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

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
