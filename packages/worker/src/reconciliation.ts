import type { JsonValue } from "../../db/src/types.js";
import type { TaskActionRecord } from "../../db/src/task-actions.js";

export type ProviderLookupResult =
  | { status: "succeeded"; result: JsonValue; providerReference?: string; evidence: string }
  | { status: "not_executed"; definitive: boolean; evidence: string }
  | { status: "indeterminate"; reason: string };

export interface ExternalActionReconciliationStore {
  listUnknown(input?: { userId?: string; limit?: number }): Promise<TaskActionRecord[]>;
  resolveUnknown(input: {
    taskId: string;
    actionKey: string;
    resolution: "succeeded" | "not_executed";
    result?: JsonValue;
    providerReference?: string;
    reason: string;
  }): Promise<TaskActionRecord>;
}

export interface ExternalActionProviderLookup {
  providerName: string;
  lookup(input: {
    idempotencyKey: string;
    payloadHash: string;
    taskId: string;
    actionKey: string;
  }): Promise<ProviderLookupResult>;
}

export interface ReconciliationReport {
  examined: number;
  resolvedSucceeded: number;
  confirmedNotExecuted: number;
  stillUnknown: number;
  errors: Array<{ taskId: string; actionKey: string; message: string }>;
}

/**
 * Reconcile only from provider evidence. A "not_executed" result is actionable
 * only when the provider adapter explicitly guarantees the lookup is definitive.
 * A normal 404/eventual-consistency miss must remain indeterminate.
 */
export async function reconcileUnknownActions(input: {
  store: ExternalActionReconciliationStore;
  provider: ExternalActionProviderLookup;
  userId?: string;
  limit?: number;
}): Promise<ReconciliationReport> {
  const actions = await input.store.listUnknown({
    ...(input.userId === undefined ? {} : { userId: input.userId }),
    ...(input.limit === undefined ? {} : { limit: input.limit })
  });
  const report: ReconciliationReport = {
    examined: actions.length,
    resolvedSucceeded: 0,
    confirmedNotExecuted: 0,
    stillUnknown: 0,
    errors: []
  };

  for (const action of actions) {
    if (action.status !== "unknown") continue;
    try {
      const outcome = await input.provider.lookup({
        idempotencyKey: action.providerIdempotencyKey,
        payloadHash: action.payloadHash,
        taskId: action.taskId,
        actionKey: action.actionKey
      });
      if (outcome.status === "succeeded") {
        if (!outcome.evidence.trim()) throw new Error("Provider success evidence is required.");
        await input.store.resolveUnknown({
          taskId: action.taskId,
          actionKey: action.actionKey,
          resolution: "succeeded",
          result: outcome.result,
          ...(outcome.providerReference === undefined ? {} : { providerReference: outcome.providerReference }),
          reason: `Provider ${input.provider.providerName} confirmed success: ${outcome.evidence}`
        });
        report.resolvedSucceeded++;
      } else if (outcome.status === "not_executed" && outcome.definitive) {
        if (!outcome.evidence.trim()) throw new Error("Definitive non-execution evidence is required.");
        await input.store.resolveUnknown({
          taskId: action.taskId,
          actionKey: action.actionKey,
          resolution: "not_executed",
          reason: `Provider ${input.provider.providerName} definitively confirmed non-execution: ${outcome.evidence}`
        });
        report.confirmedNotExecuted++;
      } else {
        report.stillUnknown++;
      }
    } catch (error) {
      report.stillUnknown++;
      report.errors.push({
        taskId: action.taskId,
        actionKey: action.actionKey,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return report;
}
