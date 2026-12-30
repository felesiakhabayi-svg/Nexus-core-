import { describe, expect, it } from "vitest";
import { runWorker, TaskExecutorRegistry, type WorkerOptions } from "../packages/worker/src/index.js";
import type { ClaimedTask, PersistedTask } from "../packages/db/src/types.js";
import type { ExternalActionStore } from "../packages/worker/src/idempotency.js";

const task: PersistedTask = {
  id: "worker-action-task", missionId: "worker-action-mission", key: "external",
  title: "External action", taskType: "test.external", payload: {}, dependsOn: [],
  requiresApproval: false, status: "running", attempts: 1, maxAttempts: 2,
  availableAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString()
};

describe("worker external action integration", () => {
  it("exposes the durable action helper to trusted task executors", async () => {
    const shutdown = new AbortController();
    const claim: ClaimedTask = {
      task, workerId: "worker-action", leaseExpiresAt: new Date(Date.now()+60_000).toISOString(),
      heartbeatAt: new Date().toISOString(), leaseGeneration: 7, idempotencyKey: task.id
    };
    const events: string[] = [];
    let delivered = false;
    const repository: WorkerOptions["repository"] = {
      claimNextTask: async () => { if (delivered) return null; delivered = true; return claim; },
      heartbeatTask: async input => ({ taskId: input.taskId, workerId: input.workerId, leaseGeneration: input.leaseGeneration, leaseExpiresAt: new Date(Date.now()+60_000).toISOString(), heartbeatAt: new Date().toISOString() }),
      completeClaimedTask: async () => { events.push("task-completed"); shutdown.abort(); return { ...task, status: "completed" }; },
      failClaimedTask: async input => { events.push("task-failed:" + input.error); shutdown.abort(); return { ...task, status: "failed" }; }
    };
    const actionStore: ExternalActionStore = {
      prepare: async input => { events.push("prepare:" + input.actionKey); return { id:"a",taskId:input.taskId,actionKey:input.actionKey,payloadHash:input.payloadHash,providerIdempotencyKey:input.providerIdempotencyKey,status:"prepared",leaseGeneration:input.leaseGeneration,createdAt:"",updatedAt:"" }; },
      begin: async input => { events.push("begin:" + input.actionKey); return { id:"a",taskId:input.taskId,actionKey:input.actionKey,payloadHash:"",providerIdempotencyKey:"",status:"executing",leaseGeneration:input.leaseGeneration,createdAt:"",updatedAt:"" }; },
      succeed: async input => { events.push("succeed:" + input.actionKey); return { id:"a",taskId:input.taskId,actionKey:input.actionKey,payloadHash:"",providerIdempotencyKey:"",status:"succeeded",leaseGeneration:input.leaseGeneration,result:input.result,createdAt:"",updatedAt:"" }; },
      markUnknown: async input => { events.push("unknown:" + input.actionKey); return { id:"a",taskId:input.taskId,actionKey:input.actionKey,payloadHash:"",providerIdempotencyKey:"",status:"unknown",leaseGeneration:input.leaseGeneration,lastError:input.error,createdAt:"",updatedAt:"" }; }
    };
    const registry = new TaskExecutorRegistry().register("test.external", async (_payload, context) => {
      const result = await context.runExternalAction("create-file", { name: "a.txt" }, async ({ idempotencyKey }) => {
        events.push("provider:" + idempotencyKey);
        return { result: { fileId: "file-1" }, providerReference: "file-1" };
      });
      return result;
    });
    await runWorker({
      repository, registry, externalActions: actionStore, workerId: "worker-action",
      signal: shutdown.signal, leaseDurationSeconds: 30, heartbeatIntervalMs: 5000,
      pollIntervalMs: 50, shutdownGraceMs: 100
    });
    expect(events.map(event => event.split(":")[0])).toEqual(["prepare","begin","provider","succeed","task-completed"]);
  });
});
