import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createNexusApiServer } from "../packages/api/src/server.js";
import { ModelRegistry, ModelRouter, registerOpenRouterFreeModel, type ModelDescriptor } from "../packages/intelligence/src/index.js";
import type { ApprovalRecord, CreateMissionInput, MissionAggregate } from "../packages/db/src/types.js";

const userId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
const created: CreateMissionInput[] = [];
const approvalRequests: { missionId: string; taskId: string; userId: string; expiresAt?: string }[] = [];
const cancellations: { missionId: string; userId: string }[] = [];
const approvalDecisions: { approvalId: string; userId: string; decision: "approved" | "rejected"; reason?: string; expectedStatus: "pending" }[] = [];
function aggregateMissionId(): string { return "33333333-3333-4333-8333-333333333333"; }
const approvalFixture: ApprovalRecord = { id: "66666666-6666-4666-8666-666666666666", missionId: aggregateMissionId(), taskId: "55555555-5555-4555-8555-555555555555", userId, requestedPayloadHash: "a".repeat(64), status: "pending", createdAt: "2026-12-25T00:00:00.000Z" };
const aggregate: MissionAggregate = {
  mission: {
    id: "33333333-3333-4333-8333-333333333333", userId, goal: "Test mission",
    status: "pending", version: 1, metadata: {}, createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z"
  },
  tasks: [], events: [], approvals: []
};

let server: Server | undefined;
let baseUrl = "";

async function start(options: { authenticated?: boolean; ready?: boolean; maxBodyBytes?: number; modelRouter?: Pick<ModelRouter, "select" | "generate">; maxChatRequestsPerMinute?: number } = {}) {
  const api = createNexusApiServer({
    repository: {
      createMission: async input => {
        created.push(input);
        return { ...aggregate, mission: { ...aggregate.mission, userId: input.userId, goal: input.goal } };
      },
      getMission: async (missionId, ownerId) => missionId === aggregate.mission.id && ownerId === userId ? aggregate : null,
      requestApproval: async input => { approvalRequests.push(input); return { ...approvalFixture, missionId: input.missionId, taskId: input.taskId, userId: input.userId }; },
      decideApproval: async input => { approvalDecisions.push(input); return { ...approvalFixture, status: input.decision, userId: input.userId }; },
      cancelMission: async input => { cancellations.push(input); return { ...aggregate.mission, status: "cancelled" }; }
    },
    authenticate: async request => {
      if (options.authenticated === false || request.headers.authorization !== "Bearer valid-test-token") return null;
      return { userId };
    },
    readiness: async () => {
      if (options.ready === false) throw new Error("database unavailable");
    },
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
    ...(options.modelRouter === undefined ? {} : { modelRouter: options.modelRouter }),
    ...(options.maxChatRequestsPerMinute === undefined ? {} : { maxChatRequestsPerMinute: options.maxChatRequestsPerMinute })
  });
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  server = api;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function stop() {
  if (!server) return;
  const current = server;
  server = undefined;
  await new Promise<void>((resolve, reject) => current.close(error => error ? reject(error) : resolve()));
}

afterEach(async () => {
  created.length = 0;
  approvalRequests.length = 0;
  approvalDecisions.length = 0;
  cancellations.length = 0;
  await stop();
});

const headers = { authorization: "Bearer valid-test-token", "content-type": "application/json" };

describe("NEXUS authenticated mission API", () => {
  it("exposes liveness without requiring user authentication", async () => {
    await start({ authenticated: false });
    const response = await fetch(`${baseUrl}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("requires a verified principal for mission routes", async () => {
    await start({ authenticated: false });
    const response = await fetch(`${baseUrl}/v1/missions`, { headers });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("creates a mission using the authenticated identity, never a body-supplied owner", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/missions`, {
      method: "POST", headers,
      body: JSON.stringify({
        goal: "Research a topic",
        tasks: [{ key: "research", title: "Research", taskType: "research.mock", payload: { query: "test" } }]
      })
    });
    expect(response.status).toBe(201);
    expect(created).toHaveLength(1);
    expect(created[0]?.userId).toBe(userId);
    expect(created[0]?.tasks[0]?.maxAttempts).toBe(3);
  });

  it("rejects attempts to supply or override the owner identity", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/missions`, {
      method: "POST", headers,
      body: JSON.stringify({ userId: otherUserId, goal: "Try to impersonate", tasks: [] })
    });
    expect(response.status).toBe(400);
    expect(created).toHaveLength(0);
  });

  it("rejects empty task plans before persistence", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/missions`, {
      method: "POST", headers,
      body: JSON.stringify({ goal: "Empty plan", tasks: [] })
    });
    expect(response.status).toBe(400);
    expect(created).toHaveLength(0);
  });

  it("validates dependency graphs before persisting", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/missions`, {
      method: "POST", headers,
      body: JSON.stringify({
        goal: "Invalid graph",
        tasks: [
          { key: "a", title: "A", taskType: "test.a", dependsOn: ["b"] },
          { key: "b", title: "B", taskType: "test.b", dependsOn: ["a"] }
        ]
      })
    });
    expect(response.status).toBe(400);
    expect(created).toHaveLength(0);
  });

  it("returns a mission only within the authenticated owner scope", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/missions/33333333-3333-4333-8333-333333333333`, { headers });
    expect(response.status).toBe(200);
    expect((await response.json() as MissionAggregate).mission.id).toBe(aggregate.mission.id);
  });

  it("does not reveal whether another owner's mission exists", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/missions/44444444-4444-4444-8444-444444444444`, { headers });
    expect(response.status).toBe(404);
  });

  it("enforces the request body size limit", async () => {
    await start({ maxBodyBytes: 1024 });
    const response = await fetch(`${baseUrl}/v1/missions`, {
      method: "POST", headers,
      body: JSON.stringify({ goal: "x".repeat(2000), tasks: [] })
    });
    expect(response.status).toBe(413);
  });

  it("reports readiness failure without leaking internal errors", async () => {
    await start({ ready: false });
    const response = await fetch(`${baseUrl}/readyz`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "service_unavailable" });
  });

  it("creates approval requests using the authenticated owner identity", async () => {
    await start();
    const response = await fetch(baseUrl + "/v1/missions/33333333-3333-4333-8333-333333333333/tasks/55555555-5555-4555-8555-555555555555/approvals", {
      method: "POST", headers, body: JSON.stringify({ expiresAt: "2027-01-01T00:00:00.000Z" })
    });
    expect(response.status).toBe(201);
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]).toMatchObject({ userId, taskId: "55555555-5555-4555-8555-555555555555" });
  });

  it("records approval decisions under the authenticated owner identity", async () => {
    await start();
    const response = await fetch(baseUrl + "/v1/approvals/66666666-6666-4666-8666-666666666666/decision", {
      method: "POST", headers, body: JSON.stringify({ decision: "approved", reason: "Reviewed task details" })
    });
    expect(response.status).toBe(200);
    expect(approvalDecisions).toHaveLength(1);
    expect(approvalDecisions[0]).toMatchObject({ userId, decision: "approved", expectedStatus: "pending" });
  });

  it("rejects malformed approval decisions", async () => {
    await start();
    const response = await fetch(baseUrl + "/v1/approvals/66666666-6666-4666-8666-666666666666/decision", {
      method: "POST", headers, body: JSON.stringify({ decision: "maybe", userId: otherUserId })
    });
    expect(response.status).toBe(400);
    expect(approvalDecisions).toHaveLength(0);
  });

  it("cancels a mission only for the authenticated owner", async () => {
    await start();
    const response = await fetch(baseUrl + "/v1/missions/33333333-3333-4333-8333-333333333333", { method: "DELETE", headers });
    expect(response.status).toBe(200);
    expect(cancellations).toEqual([{ missionId: "33333333-3333-4333-8333-333333333333", userId }]);
    expect((await response.json() as { mission: { status: string } }).mission.status).toBe("cancelled");
  });


  it("serves authenticated chat through the configured free OpenRouter model", async () => {
    const registry = new ModelRegistry();
    const model: ModelDescriptor = {
      providerId: "openrouter",
      modelId: "nvidia/nemotron-3.5-lightning:free",
      displayName: "NVIDIA Nemotron free test",
      capabilities: ["chat", "reasoning"],
      costTier: "free",
      enabled: true
    };
    registry.registerProvider({
      providerId: "openrouter",
      generate: async (selected, request) => ({
        providerId: "openrouter",
        modelId: selected.modelId,
        text: `Reply to: ${request.messages.at(-1)?.content ?? ""}`,
        finishReason: "stop"
      })
    });
    registry.registerModel(model);
    await start({ modelRouter: new ModelRouter(registry) });
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers,
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello NEXUS" }], maxOutputTokens: 128 })
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      providerId: "openrouter",
      modelId: "nvidia/nemotron-3.5-lightning:free",
      text: "Reply to: Hello NEXUS",
      finishReason: "stop"
    });
  });

  it("does not allow chat without a configured model router", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers,
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] })
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "model_provider_not_configured" });
  });

  it("validates chat input and rejects unsupported fields", async () => {
    const registry = new ModelRegistry();
    registry.registerProvider({
      providerId: "openrouter",
      generate: async selected => ({
        providerId: "openrouter", modelId: selected.modelId, text: "unused", finishReason: "stop"
      })
    });
    registry.registerModel({
      providerId: "openrouter", modelId: "nvidia/test:free", displayName: "Test free",
      capabilities: ["chat"], costTier: "free", enabled: true
    });
    await start({ modelRouter: new ModelRouter(registry) });
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers,
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], providerApiKey: "should-not-be-accepted" })
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
  });


  it("enforces a per-user chat request limit and returns retry guidance", async () => {
    const registry = new ModelRegistry();
    registry.registerProvider({
      providerId: "openrouter",
      generate: async selected => ({
        providerId: "openrouter", modelId: selected.modelId, text: "ok", finishReason: "stop"
      })
    });
    registry.registerModel({
      providerId: "openrouter", modelId: "nvidia/test:free", displayName: "Test free",
      capabilities: ["chat"], costTier: "free", enabled: true
    });
    await start({ modelRouter: new ModelRouter(registry), maxChatRequestsPerMinute: 2 });
    const sendChat = () => fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers,
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] })
    });
    expect((await sendChat()).status).toBe(200);
    expect((await sendChat()).status).toBe(200);
    const limited = await sendChat();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ error: "chat_rate_limit_exceeded" });
  });

  it("routes an authenticated API chat request through the real OpenRouter adapter using mocked HTTP", async () => {
    const registry = new ModelRegistry();
    const outbound: { url: string; init: RequestInit | undefined }[] = [];
    registerOpenRouterFreeModel(registry, {
      options: {
        apiKey: "server-side-test-secret",
        fetch: async (input, init) => {
          outbound.push({ url: String(input), init });
          return new Response(JSON.stringify({
            id: "or-test-request",
            choices: [{ message: { role: "assistant", content: "NEXUS adapter path verified." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 }
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
      },
      model: {
        providerId: "openrouter",
        modelId: "nvidia/nemotron-3.5-lightning:free",
        displayName: "NVIDIA Nemotron free integration test",
        capabilities: ["chat", "reasoning", "coding"],
        costTier: "free",
        enabled: true
      }
    });
    await start({ modelRouter: new ModelRouter(registry) });

    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        messages: [
          { role: "system", content: "Answer concisely." },
          { role: "user", content: "Verify the NEXUS provider path." }
        ],
        temperature: 0.2,
        maxOutputTokens: 96
      })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      providerId: "openrouter",
      modelId: "nvidia/nemotron-3.5-lightning:free",
      text: "NEXUS adapter path verified.",
      finishReason: "stop",
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 }
    });
    expect(outbound).toHaveLength(1);
    expect(outbound[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(new Headers(outbound[0]?.init?.headers).get("authorization")).toBe("Bearer server-side-test-secret");
    expect(JSON.parse(String(outbound[0]?.init?.body))).toEqual({
      model: "nvidia/nemotron-3.5-lightning:free",
      messages: [
        { role: "system", content: "Answer concisely." },
        { role: "user", content: "Verify the NEXUS provider path." }
      ],
      temperature: 0.2,
      max_tokens: 96
    });
  });

  it("rejects unsupported HTTP routes", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/admin`, { headers });
    expect(response.status).toBe(404);
  });
});
