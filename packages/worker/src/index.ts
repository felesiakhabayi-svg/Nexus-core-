import {
  calculateRetryDelay,
  DEFAULT_RETRY_POLICY,
  resolveRetryPolicy,
  type RetryPolicy
} from "../../core/src/index.js";
import { isRetryableError, errorMessage, NonRetryableTaskError } from "../../core/src/errors.js";
import type { ClaimedTask, JsonValue } from "../../db/src/types.js";
import type { MissionRepository } from "../../db/src/repository.js";
import type { ExternalActionStore } from "./idempotency.js";
import { runIdempotentAction, ExternalActionOutcomeUnknownError } from "./idempotency.js";

export interface TaskExecutorContext {
  signal: AbortSignal;
  attempt: number;
  workerId: string;
  idempotencyKey: string;
  task: ClaimedTask["task"];
  /** Durable action ledger wrapper. Provider calls must pass the supplied key through unchanged. */
  runExternalAction<T extends JsonValue>(
    actionKey: string,
    payload: JsonValue,
    execute: (input: { idempotencyKey: string }) => Promise<{ result: T; providerReference?: string }>
  ): Promise<T>;
}

export type TaskExecutor = (
  payload: Record<string, JsonValue>,
  context: TaskExecutorContext
) => Promise<JsonValue>;

export class TaskExecutorRegistry {
  private readonly executors = new Map<string, TaskExecutor>();

  register(taskType: string, executor: TaskExecutor): this {
    const key = taskType.trim();
    if (!key) throw new TypeError("taskType is required.");
    if (this.executors.has(key)) throw new Error(`An executor is already registered for '${key}'.`);
    this.executors.set(key, executor);
    return this;
  }

  resolve(taskType: string): TaskExecutor {
    const executor = this.executors.get(taskType);
    if (!executor) throw new NonRetryableTaskError(`No trusted executor is registered for task type '${taskType}'.`);
    return executor;
  }

  has(taskType: string): boolean {
    return this.executors.has(taskType);
  }
}

type WorkerRepository = Pick<
  MissionRepository,
  "claimNextTask" | "heartbeatTask" | "completeClaimedTask" | "failClaimedTask"
>;

export interface WorkerOptions {
  repository: WorkerRepository;
  registry: TaskExecutorRegistry;
  /** Required for executors that call context.runExternalAction. */
  externalActions?: ExternalActionStore;
  workerId: string;
  signal: AbortSignal;
  leaseDurationSeconds: number;
  /** Must be comfortably shorter than the lease duration. Defaults to one third. */
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  maxConcurrency?: number;
  /** Time allowed for active executors to finish after shutdown is requested. */
  shutdownGraceMs?: number;
  retryPolicy?: Partial<RetryPolicy>;
  random?: () => number;
  onError?: (error: unknown) => void;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function validateOptions(options: WorkerOptions): {
  heartbeatIntervalMs: number;
  pollIntervalMs: number;
  maxConcurrency: number;
  shutdownGraceMs: number;
  retryPolicy: RetryPolicy;
} {
  if (!options.workerId.trim() || options.workerId.length > 128) {
    throw new TypeError("workerId must contain 1 to 128 characters.");
  }
  if (!Number.isInteger(options.leaseDurationSeconds) || options.leaseDurationSeconds < 5 || options.leaseDurationSeconds > 3600) {
    throw new TypeError("leaseDurationSeconds must be an integer from 5 to 3600.");
  }
  const leaseMs = options.leaseDurationSeconds * 1000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? Math.floor(leaseMs / 3);
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const maxConcurrency = options.maxConcurrency ?? 1;
  const shutdownGraceMs = options.shutdownGraceMs ?? 10_000;
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 250 || heartbeatIntervalMs >= leaseMs / 2) {
    throw new TypeError("heartbeatIntervalMs must be at least 250ms and less than half the lease duration.");
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 50 || pollIntervalMs > 60_000) {
    throw new TypeError("pollIntervalMs must be an integer from 50 to 60000.");
  }
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64) {
    throw new TypeError("maxConcurrency must be an integer from 1 to 64.");
  }
  if (!Number.isInteger(shutdownGraceMs) || shutdownGraceMs < 0 || shutdownGraceMs > 120_000) {
    throw new TypeError("shutdownGraceMs must be an integer from 0 to 120000.");
  }
  return {
    heartbeatIntervalMs,
    pollIntervalMs,
    maxConcurrency,
    shutdownGraceMs,
    retryPolicy: resolveRetryPolicy(options.retryPolicy ?? DEFAULT_RETRY_POLICY)
  };
}

async function executeClaim(
  options: WorkerOptions,
  claim: ClaimedTask,
  settings: ReturnType<typeof validateOptions>,
  shutdownSignal: AbortSignal
): Promise<void> {
  const controller = new AbortController();
  const abortForShutdown = () => controller.abort(shutdownSignal.reason);
  if (shutdownSignal.aborted) abortForShutdown();
  else shutdownSignal.addEventListener("abort", abortForShutdown, { once: true });

  let heartbeatStopped = false;
  const heartbeatLoop = (async () => {
    while (!heartbeatStopped && !controller.signal.aborted) {
      await delay(settings.heartbeatIntervalMs, controller.signal);
      if (heartbeatStopped || controller.signal.aborted) return;
      try {
        await options.repository.heartbeatTask({
          taskId: claim.task.id,
          workerId: claim.workerId,
          leaseGeneration: claim.leaseGeneration,
          leaseDurationSeconds: options.leaseDurationSeconds
        });
      } catch (error) {
        options.onError?.(error);
        controller.abort(error);
        return;
      }
    }
  })();

  try {
    const executor = options.registry.resolve(claim.task.taskType);
    const output = await executor(claim.task.payload, {
      signal: controller.signal,
      attempt: claim.task.attempts,
      workerId: claim.workerId,
      idempotencyKey: claim.idempotencyKey,
      task: claim.task,
      runExternalAction: async <T extends JsonValue>(
        actionKey: string,
        payload: JsonValue,
        execute: (input: { idempotencyKey: string }) => Promise<{ result: T; providerReference?: string }>
      ): Promise<T> => {
        if (!options.externalActions) {
          throw new NonRetryableTaskError("This executor requires the durable external action ledger, but no action store is configured.");
        }
        return runIdempotentAction({
          store: options.externalActions,
          context: { taskId: claim.task.id, workerId: claim.workerId, leaseGeneration: claim.leaseGeneration },
          actionKey,
          payload,
          signal: controller.signal,
          execute
        });
      }
    });
    if (controller.signal.aborted) return;
    await options.repository.completeClaimedTask({
      taskId: claim.task.id,
      workerId: claim.workerId,
      leaseGeneration: claim.leaseGeneration,
      output
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof ExternalActionOutcomeUnknownError) {
      // Keep the task recoverable but unclaimable until an operator reconciles
      // the provider outcome. The lease expires naturally; no retry is scheduled.
      options.onError?.(error);
      return;
    }
    const retryable = isRetryableError(error) && claim.task.attempts <= settings.retryPolicy.maxRetries;
    const delayMs = retryable
      ? calculateRetryDelay(claim.task.attempts, settings.retryPolicy, options.random)
      : 0;
    try {
      await options.repository.failClaimedTask({
        taskId: claim.task.id,
        workerId: claim.workerId,
        leaseGeneration: claim.leaseGeneration,
        error: errorMessage(error),
        retryable,
        retryDelaySeconds: Math.min(86_400, Math.ceil(delayMs / 1000))
      });
    } catch (persistenceError) {
      options.onError?.(persistenceError);
    }
  } finally {
    heartbeatStopped = true;
    controller.abort();
    shutdownSignal.removeEventListener("abort", abortForShutdown);
    await heartbeatLoop;
  }
}

/**
 * Runs a provider-neutral, at-least-once worker process.
 * External effects should use context.runExternalAction and pass its stable
 * provider key to the provider. Ambiguous outcomes are parked, never replayed.
 */
export async function runWorker(options: WorkerOptions): Promise<void> {
  const settings = validateOptions(options);
  const active = new Set<Promise<void>>();
  const runningControllers = new Set<AbortController>();

  while (!options.signal.aborted) {
    while (!options.signal.aborted && active.size < settings.maxConcurrency) {
      let claim: ClaimedTask | null;
      try {
        claim = await options.repository.claimNextTask({
          workerId: options.workerId,
          leaseDurationSeconds: options.leaseDurationSeconds
        });
      } catch (error) {
        options.onError?.(error);
        break;
      }
      if (!claim) break;

      const taskController = new AbortController();
      runningControllers.add(taskController);
      const promise = executeClaim(options, claim, settings, taskController.signal)
        .catch((error) => options.onError?.(error))
        .finally(() => {
          runningControllers.delete(taskController);
          active.delete(promise);
        });
      active.add(promise);
    }

    if (options.signal.aborted) break;
    if (active.size >= settings.maxConcurrency) {
      await Promise.race([...active, delay(settings.pollIntervalMs, options.signal)]);
    } else {
      await delay(settings.pollIntervalMs, options.signal);
    }
  }

  if (active.size > 0 && settings.shutdownGraceMs > 0) {
    await Promise.race([Promise.allSettled(active), delay(settings.shutdownGraceMs)]);
  }
  for (const controller of runningControllers) controller.abort(options.signal.reason);
  if (active.size > 0) {
    await Promise.race([Promise.allSettled(active), delay(settings.shutdownGraceMs)]);
  }
}

export { reconcileUnknownActions } from "./reconciliation.js";
export type { ExternalActionProviderLookup, ExternalActionReconciliationStore, ProviderLookupResult, ReconciliationReport } from "./reconciliation.js";
