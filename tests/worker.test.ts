import { describe, expect, it } from "vitest";
import { RetryableTaskError } from "../packages/core/src/errors.js";
import { runWorker, TaskExecutorRegistry, type WorkerOptions } from "../packages/worker/src/index.js";
import type { ClaimedTask, PersistedTask } from "../packages/db/src/types.js";

const task: PersistedTask = {
  id: "task-123",
  missionId: "mission-123",
  key: "work",
  title: "Do work",
  taskType: "test.work",
  payload: { value: "input" },
  dependsOn: [],
  requiresApproval: false,
  status: "running",
  attempts: 1,
  maxAttempts: 3,
  availableAt: "2026-12-23T00:00:00.000Z",
  createdAt: "2026-12-23T00:00:00.000Z",
  updatedAt: "2026-12-23T00:00:00.000Z"
};

function makeClaim(): ClaimedTask {
  return {
    task,
    workerId: "worker-test",
    leaseExpiresAt: "2026-12-23T00:01:00.000Z",
    heartbeatAt: "2026-12-23T00:00:00.000Z",
    leaseGeneration: 4,
    idempotencyKey: task.id
  };
}

function makeRepository(
  shutdown: AbortController,
  captured: { completed: unknown[]; failed: unknown[]; heartbeats: number[] }
): WorkerOptions["repository"] {
  let delivered = false;
  return {
    claimNextTask: async () => {
      if (delivered) return null;
      delivered = true;
      return makeClaim();
    },
    heartbeatTask: async (input) => {
      captured.heartbeats.push(input.leaseGeneration);
      return {
        taskId: input.taskId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        leaseExpiresAt: "2026-12-23T00:02:00.000Z",
        heartbeatAt: "2026-12-23T00:01:00.000Z"
      };
    },
    completeClaimedTask: async (input) => {
      captured.completed.push(input);
      shutdown.abort();
      return { ...task, status: "completed", output: input.output };
    },
    failClaimedTask: async (input) => {
      captured.failed.push(input);
      shutdown.abort();
      return { ...task, status: input.retryable === false ? "failed" : "retry_wait", error: input.error };
    }
  };
}

function options(
  shutdown: AbortController,
  registry: TaskExecutorRegistry,
  captured: { completed: unknown[]; failed: unknown[]; heartbeats: number[] }
): WorkerOptions {
  return {
    repository: makeRepository(shutdown, captured),
    registry,
    workerId: "worker-test",
    signal: shutdown.signal,
    leaseDurationSeconds: 30,
    heartbeatIntervalMs: 5000,
    pollIntervalMs: 50,
    shutdownGraceMs: 100,
    random: () => 0.5
  };
}

describe("NEXUS worker runtime", () => {
  it("requires unique trusted executor registrations", () => {
    const registry = new TaskExecutorRegistry();
    registry.register("test.work", async () => ({ ok: true }));
    expect(registry.has("test.work")).toBe(true);
    expect(() => registry.register("test.work", async () => ({ ok: false }))).toThrow("already registered");
    expect(() => registry.register(" ", async () => ({}))).toThrow("taskType is required");
  });

  it("executes a claimed task and propagates its stable idempotency key", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };
    let receivedKey = "";
    const registry = new TaskExecutorRegistry().register("test.work", async (_payload, context) => {
      receivedKey = context.idempotencyKey;
      expect(context.attempt).toBe(1);
      expect(context.workerId).toBe("worker-test");
      expect(context.signal.aborted).toBe(false);
      return { ok: true };
    });

    await runWorker(options(shutdown, registry, captured));

    expect(receivedKey).toBe(task.id);
    expect(captured.completed).toHaveLength(1);
    expect(captured.failed).toHaveLength(0);
  });

  it("retries only explicitly retryable failures", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };
    const registry = new TaskExecutorRegistry().register("test.work", async () => {
      throw new RetryableTaskError("Temporary provider outage");
    });

    await runWorker(options(shutdown, registry, captured));

    expect(captured.failed).toHaveLength(1);
    expect(captured.failed[0]).toMatchObject({
      retryable: true,
      retryDelaySeconds: 1,
      error: "Temporary provider outage"
    });
  });

  it("marks unknown executor errors terminal instead of retrying blindly", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };
    const registry = new TaskExecutorRegistry().register("test.work", async () => {
      throw new Error("Invalid task input");
    });

    await runWorker(options(shutdown, registry, captured));

    expect(captured.failed).toHaveLength(1);
    expect(captured.failed[0]).toMatchObject({
      retryable: false,
      retryDelaySeconds: 0,
      error: "Invalid task input"
    });
  });

  it("fails closed when a persisted task type has no trusted executor", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };

    await runWorker(options(shutdown, new TaskExecutorRegistry(), captured));

    expect(captured.failed).toHaveLength(1);
    expect(captured.failed[0]).toMatchObject({
      retryable: false,
      error: "No trusted executor is registered for task type 'test.work'."
    });
  }); 
  it("returns after bounded shutdown when an executor ignores AbortSignal", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const registry = new TaskExecutorRegistry().register("test.work", async () => {
      markStarted();
      return await new Promise<never>(() => {});
    });

    const worker = runWorker({
      ...options(shutdown, registry, captured),
      shutdownGraceMs: 50
    });
    await started;
    shutdown.abort();

    const stopped = await Promise.race([
      worker.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))
    ]);
    expect(stopped).toBe(true);
    expect(captured.completed).toHaveLength(0);
    expect(captured.failed).toHaveLength(0);
  });


  it("aborts executor work and refuses finalization when heartbeat ownership is lost", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const registry = new TaskExecutorRegistry().register("test.work", async (_payload, context) => {
      markStarted();
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      shutdown.abort();
      return { shouldNotComplete: true };
    });
    const repository = {
      ...makeRepository(shutdown, captured),
      heartbeatTask: async () => {
        throw new Error("Database connection lost during heartbeat");
      }
    };

    const worker = runWorker({
      ...options(shutdown, registry, captured),
      repository,
      heartbeatIntervalMs: 250,
      shutdownGraceMs: 100
    });
    await started;
    await worker;

    expect(captured.heartbeats).toHaveLength(0);
    expect(captured.completed).toHaveLength(0);
    expect(captured.failed).toHaveLength(0);
  });

  it("honors a zero-retry worker policy even for retryable errors", async () => {
    const shutdown = new AbortController();
    const captured = { completed: [] as unknown[], failed: [] as unknown[], heartbeats: [] as number[] };
    const registry = new TaskExecutorRegistry().register("test.work", async () => {
      throw new RetryableTaskError("Transient error, but retries are disabled");
    });

    await runWorker({
      ...options(shutdown, registry, captured),
      retryPolicy: { maxRetries: 0 }
    });

    expect(captured.failed).toHaveLength(1);
    expect(captured.failed[0]).toMatchObject({
      retryable: false,
      retryDelaySeconds: 0
    });
  });

});
