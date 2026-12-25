import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createNexusApiServer } from "../packages/api/src/server.js";
import type { CreateMissionInput, MissionAggregate } from "../packages/db/src/types.js";

const userId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
const created: CreateMissionInput[] = [];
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

async function start(options: { authenticated?: boolean; ready?: boolean; maxBodyBytes?: number } = {}) {
  const api = createNexusApiServer({
    repository: {
      createMission: async input => {
        created.push(input);
        return { ...aggregate, mission: { ...aggregate.mission, userId: input.userId, goal: input.goal } };
      },
      getMission: async (missionId, ownerId) => missionId === aggregate.mission.id && ownerId === userId ? aggregate : null
    },
    authenticate: async request => {
      if (options.authenticated === false || request.headers.authorization !== "Bearer valid-test-token") return null;
      return { userId };
    },
    readiness: async () => {
      if (options.ready === false) throw new Error("database unavailable");
    },
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes })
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

  it("rejects unsupported HTTP routes", async () => {
    await start();
    const response = await fetch(`${baseUrl}/v1/admin`, { headers });
    expect(response.status).toBe(404);
  });
});
