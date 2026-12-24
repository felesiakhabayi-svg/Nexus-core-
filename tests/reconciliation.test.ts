import { describe, expect, it } from "vitest";
import { reconcileUnknownActions, type ExternalActionReconciliationStore, type ExternalActionProviderLookup } from "../packages/worker/src/reconciliation.js";
import type { TaskActionRecord } from "../packages/db/src/task-actions.js";

const action: TaskActionRecord = {
  id: "action-1", taskId: "task-1", actionKey: "send-email",
  payloadHash: "a".repeat(64), providerIdempotencyKey: "nexus-provider-key",
  status: "unknown", leaseGeneration: 2, createdAt: "", updatedAt: ""
};

function fakeStore() {
  const resolved: Array<{ resolution: string; reason: string }> = [];
  const store: ExternalActionReconciliationStore = {
    listUnknown: async () => [action],
    resolveUnknown: async input => {
      resolved.push({ resolution: input.resolution, reason: input.reason });
      return { ...action, status: input.resolution === "succeeded" ? "succeeded" : "prepared" };
    }
  };
  return { store, resolved };
}

describe("external action reconciliation", () => {
  it("records a provider-confirmed success receipt", async () => {
    const fake = fakeStore();
    const provider: ExternalActionProviderLookup = {
      providerName: "ExampleProvider",
      lookup: async input => {
        expect(input.idempotencyKey).toBe(action.providerIdempotencyKey);
        expect(input.payloadHash).toBe(action.payloadHash);
        return { status: "succeeded", result: { messageId: "msg-1" }, providerReference: "msg-1", evidence: "Provider lookup returned the accepted message receipt." };
      }
    };
    const report = await reconcileUnknownActions({ store: fake.store, provider });
    expect(report).toMatchObject({ examined: 1, resolvedSucceeded: 1, confirmedNotExecuted: 0, stillUnknown: 0 });
    expect(fake.resolved[0]?.resolution).toBe("succeeded");
  });

  it("requeues only when the provider guarantees non-execution", async () => {
    const fake = fakeStore();
    const provider: ExternalActionProviderLookup = {
      providerName: "ExampleProvider",
      lookup: async () => ({ status: "not_executed", definitive: true, evidence: "Provider's idempotency-key ledger confirms no operation was accepted." })
    };
    const report = await reconcileUnknownActions({ store: fake.store, provider });
    expect(report.confirmedNotExecuted).toBe(1);
    expect(fake.resolved[0]?.resolution).toBe("not_executed");
  });

  it("does not requeue from an ordinary non-definitive not-found result", async () => {
    const fake = fakeStore();
    const provider: ExternalActionProviderLookup = {
      providerName: "EventuallyConsistentProvider",
      lookup: async () => ({ status: "not_executed", definitive: false, evidence: "No record visible yet." })
    };
    const report = await reconcileUnknownActions({ store: fake.store, provider });
    expect(report.stillUnknown).toBe(1);
    expect(fake.resolved).toHaveLength(0);
  });

  it("keeps an action unknown when provider lookup is indeterminate", async () => {
    const fake = fakeStore();
    const provider: ExternalActionProviderLookup = {
      providerName: "ExampleProvider",
      lookup: async () => ({ status: "indeterminate", reason: "Provider lookup is temporarily unavailable." })
    };
    const report = await reconcileUnknownActions({ store: fake.store, provider });
    expect(report.stillUnknown).toBe(1);
    expect(fake.resolved).toHaveLength(0);
  });

  it("captures provider errors without authorizing replay", async () => {
    const fake = fakeStore();
    const provider: ExternalActionProviderLookup = {
      providerName: "ExampleProvider",
      lookup: async () => { throw new Error("Provider timeout"); }
    };
    const report = await reconcileUnknownActions({ store: fake.store, provider });
    expect(report.stillUnknown).toBe(1);
    expect(report.errors).toEqual([{ taskId: "task-1", actionKey: "send-email", message: "Provider timeout" }]);
    expect(fake.resolved).toHaveLength(0);
  });
});
