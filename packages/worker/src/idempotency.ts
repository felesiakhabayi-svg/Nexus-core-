import { createHash } from "node:crypto";
import type { JsonValue } from "../../db/src/types.js";
import type { TaskActionRecord, TaskActionStatus } from "../../db/src/task-actions.js";

export interface ExternalActionContext {
  taskId: string;
  workerId: string;
  leaseGeneration: number;
}

export interface ExternalActionStore {
  prepare(input: ExternalActionContext & {
    actionKey: string; payloadHash: string; providerIdempotencyKey: string;
  }): Promise<TaskActionRecord>;
  begin(input: ExternalActionContext & { actionKey: string }): Promise<TaskActionRecord>;
  succeed(input: {
    taskId: string; actionKey: string; workerId: string; leaseGeneration: number;
    result: JsonValue; providerReference?: string;
  }): Promise<TaskActionRecord>;
  markUnknown(input: {
    taskId: string; actionKey: string; leaseGeneration: number; error: string;
  }): Promise<TaskActionRecord>;
}

export class ExternalActionOutcomeUnknownError extends Error {
  readonly actionStatus: TaskActionStatus = "unknown";
  constructor(actionKey: string, options?: ErrorOptions) {
    super(`External action '${actionKey}' has an unknown provider outcome and must be reconciled before retry.`, options);
    this.name = "ExternalActionOutcomeUnknownError";
  }
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(",")}}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Executes one logical external action at most once unless the provider supports
 * the stable idempotency key. Any ambiguous failure is parked as "unknown".
 * The caller must use a unique actionKey per logical operation within a task.
 */
export async function runIdempotentAction<T extends JsonValue>(input: {
  store: ExternalActionStore;
  context: ExternalActionContext;
  actionKey: string;
  payload: JsonValue;
  signal?: AbortSignal;
  execute: (input: { idempotencyKey: string }) => Promise<{
    result: T;
    providerReference?: string;
  }>;
}): Promise<T> {
  if (!input.actionKey.trim() || input.actionKey.length > 200) {
    throw new TypeError("actionKey must contain 1 to 200 characters.");
  }
  const payloadHash = sha256(canonical(input.payload));
  const providerIdempotencyKey = `nexus_${sha256(`${input.context.taskId}\0${input.actionKey}`)}`;
  const action = await input.store.prepare({
    ...input.context, actionKey: input.actionKey, payloadHash, providerIdempotencyKey
  });

  if (action.status === "succeeded") return action.result as T;
  if (action.status === "unknown") throw new ExternalActionOutcomeUnknownError(input.actionKey);
  if (action.status !== "prepared") {
    throw new ExternalActionOutcomeUnknownError(input.actionKey);
  }

  await input.store.begin({ ...input.context, actionKey: input.actionKey });
  try {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("Worker lease was lost before provider execution.");
    const response = await input.execute({ idempotencyKey: providerIdempotencyKey });
    await input.store.succeed({
      taskId: input.context.taskId,
      actionKey: input.actionKey,
      workerId: input.context.workerId,
      leaseGeneration: input.context.leaseGeneration,
      result: response.result,
      ...(response.providerReference === undefined ? {} : { providerReference: response.providerReference })
    });
    return response.result;
  } catch (error) {
    // This also covers a provider success followed by a lost response or a
    // receipt-write failure. Never infer that an external side effect did not occur.
    try {
      await input.store.markUnknown({
        taskId: input.context.taskId,
        actionKey: input.actionKey,
        leaseGeneration: input.context.leaseGeneration,
        error: error instanceof Error ? error.message : String(error)
      });
    } catch {
      // Leaving "executing" is safe: a later lease will convert it to "unknown".
    }
    throw new ExternalActionOutcomeUnknownError(input.actionKey, { cause: error });
  }
}
