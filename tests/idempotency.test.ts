import { describe, expect, it } from "vitest";
import { runIdempotentAction, ExternalActionOutcomeUnknownError, type ExternalActionStore } from "../packages/worker/src/idempotency.js";
import type { TaskActionRecord } from "../packages/db/src/task-actions.js";

function record(status: TaskActionRecord["status"], result?: unknown): TaskActionRecord {
  return {
    id: "action-1", taskId: "task-1", actionKey: "send-request", payloadHash: "a".repeat(64),
    providerIdempotencyKey: "provider-key", status, leaseGeneration: 1,
    ...(result === undefined ? {} : { result: result as never }),
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString()
  };
}

function store(initial: TaskActionRecord["status"] = "prepared") {
  let current = record(initial, initial === "succeeded" ? { delivered: true } : undefined);
  const calls: string[] = [];
  const repository: ExternalActionStore = {
    prepare: async input => {
      calls.push("prepare:" + input.payloadHash + ":" + input.providerIdempotencyKey);
      return current;
    },
    begin: async () => { calls.push("begin"); current = { ...current, status: "executing" }; return current; },
    succeed: async input => {
      calls.push("succeed");
      current = { ...current, status: "succeeded", result: input.result };
      return current;
    },
    markUnknown: async () => { calls.push("unknown"); current = { ...current, status: "unknown" }; return current; }
  };
  return { repository, calls, get current() { return current; } };
}

describe("external action idempotency", () => {
  it("uses a stable provider key and records a successful action", async () => {
    const fake = store();
    let providerCalls = 0;
    const result = await runIdempotentAction({
      store: fake.repository,
      context: { taskId: "task-1", workerId: "worker-a", leaseGeneration: 1 },
      actionKey: "send-request",
      payload: { recipient: "example", body: "hello" },
      execute: async ({ idempotencyKey }) => {
        providerCalls++;
        expect(idempotencyKey).toMatch(/^nexus_[a-f0-9]{64}$/);
        return { result: { accepted: true }, providerReference: "provider-123" };
      }
    });
    expect(result).toEqual({ accepted: true });
    expect(providerCalls).toBe(1);
    expect(fake.current.status).toBe("succeeded");
  });

  it("returns the stored receipt without calling the provider again", async () => {
    const fake = store("succeeded");
    let providerCalls = 0;
    const result = await runIdempotentAction({
      store: fake.repository,
      context: { taskId: "task-1", workerId: "worker-b", leaseGeneration: 2 },
      actionKey: "send-request",
      payload: { recipient: "example", body: "hello" },
      execute: async () => { providerCalls++; return { result: { duplicate: true } }; }
    });
    expect(result).toEqual({ delivered: true });
    expect(providerCalls).toBe(0);
  });

  it("refuses to repeat an action with an unknown provider outcome", async () => {
    const fake = store("unknown");
    let providerCalls = 0;
    await expect(runIdempotentAction({
      store: fake.repository,
      context: { taskId: "task-1", workerId: "worker-b", leaseGeneration: 2 },
      actionKey: "send-request",
      payload: { recipient: "example", body: "hello" },
      execute: async () => { providerCalls++; return { result: { sent: true } }; }
    })).rejects.toBeInstanceOf(ExternalActionOutcomeUnknownError);
    expect(providerCalls).toBe(0);
  });

  it("parks a provider timeout as unknown rather than retrying", async () => {
    const fake = store();
    let providerCalls = 0;
    await expect(runIdempotentAction({
      store: fake.repository,
      context: { taskId: "task-1", workerId: "worker-a", leaseGeneration: 1 },
      actionKey: "create-file",
      payload: { name: "report.txt" },
      execute: async () => { providerCalls++; throw new Error("connection reset after request"); }
    })).rejects.toBeInstanceOf(ExternalActionOutcomeUnknownError);
    expect(providerCalls).toBe(1);
    expect(fake.current.status).toBe("unknown");
  });

  it("rejects changed payloads through the durable store contract", async () => {
    const fake = store();
    const payloads: string[] = [];
    const wrapped: ExternalActionStore = {
      ...fake.repository,
      prepare: async input => {
        payloads.push(input.payloadHash);
        if (payloads.length > 1 && payloads[0] !== input.payloadHash) throw new Error("Action key was reused with a different payload.");
        return fake.repository.prepare(input);
      }
    };
    const common = {
      store: wrapped, context: { taskId: "task-1", workerId: "worker-a", leaseGeneration: 1 },
      actionKey: "create-file", execute: async () => ({ result: { ok: true } })
    };
    await runIdempotentAction({ ...common, payload: { name: "a.txt" } });
    await expect(runIdempotentAction({ ...common, payload: { name: "b.txt" } })).rejects.toThrow("different payload");
  });
});
