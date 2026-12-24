import { describe, expect, it } from "vitest";
import {
  PostgresMissionRepository,
  type SqlConnection,
  type SqlResult,
  type TransactionalSqlExecutor
} from "../packages/db/src/index.js";

const approvalRow = {
  id: "approval-1",
  mission_id: "mission-1",
  task_id: "task-1",
  user_id: "user-1",
  requested_payload_hash: "a".repeat(64),
  status: "pending" as const,
  decision_reason: null,
  approved_by: null,
  expires_at: null,
  decided_at: null,
  created_at: "2026-12-22T10:00:00.000Z"
};

const taskRow = {
  id: "task-1", mission_id: "mission-1", task_key: "task-1", title: "Task",
  task_type: "test", payload: {}, depends_on: [], requires_approval: true,
  status: "waiting_approval", attempts: 0, max_attempts: 3, output: null,
  error: null, available_at: "2026-12-22T10:00:00.000Z",
  created_at: "2026-12-22T10:00:00.000Z", updated_at: "2026-12-22T10:00:00.000Z",
  lease_owner: null, lease_expires_at: null, heartbeat_at: null, lease_generation: 0
};

const missionRow = {
  id: "mission-1", user_id: "user-1", goal: "Test approval",
  status: "waiting_approval", version: 2, metadata: {},
  created_at: "2026-12-22T10:00:00.000Z", updated_at: "2026-12-22T10:01:00.000Z"
};

class RecordingExecutor implements TransactionalSqlExecutor {
  readonly calls: Array<{ sql: string; params: readonly unknown[]; inTransaction: boolean }> = [];
  transactionCount = 0;
  rollbackCount = 0;
  failOnEventType: string | null = null;

  async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<SqlResult<Row>> {
    return this.record<Row>(sql, params, false);
  }

  async transaction<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    this.transactionCount += 1;
    const tx: SqlConnection = {
      query: <Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
        this.record<Row>(sql, params, true)
    };
    try {
      return await work(tx);
    } catch (error) {
      this.rollbackCount += 1;
      throw error;
    }
  }

  private async record<Row>(sql: string, params: readonly unknown[], inTransaction: boolean): Promise<SqlResult<Row>> {
    this.calls.push({ sql, params, inTransaction });
    if (this.failOnEventType && (sql.includes(this.failOnEventType) || params.includes(this.failOnEventType))) {
      throw new Error("simulated event insert failure");
    }
    if (sql.includes("insert into nexus.approvals")) {
      return { rows: [approvalRow as Row] };
    }
    if (sql.includes("update nexus.approvals")) {
      return {
        rows: [{
          ...approvalRow,
          status: params[2],
          decision_reason: params[3],
          approved_by: params[1],
          decided_at: "2026-12-22T10:01:00.000Z"
        } as Row]
      };
    }
    if (sql.includes("update nexus.missions")) {
      if (missionRow.status !== "waiting_approval") return { rows: [] };
      return { rows: [{ ...missionRow, status: params[1] } as Row] };
    }
    if (sql.includes("update nexus.tasks")) {
      return { rows: [{ ...taskRow, status: params[1], error: params[2] } as Row] };
    }
    return { rows: [] };
  }
}

describe("PostgresMissionRepository transaction boundaries", () => {
  it("writes an approval request and its audit event in one transaction", async () => {
    const db = new RecordingExecutor();
    const repository = new PostgresMissionRepository(db);
    const approval = await repository.createApproval({
      missionId: "mission-1", taskId: "task-1", userId: "user-1",
      requestedPayloadHash: "a".repeat(64)
    });
    expect(approval.id).toBe("approval-1");
    expect(db.transactionCount).toBe(1);
    expect(db.calls).toHaveLength(2);
    expect(db.calls.every((call) => call.inTransaction)).toBe(true);
    expect(db.calls[0]?.sql).toContain("insert into nexus.approvals");
    expect(db.calls[1]?.sql).toContain("'approval.requested'");
  });

  it("propagates an audit-event failure so the approval transaction can roll back", async () => {
    const db = new RecordingExecutor();
    db.failOnEventType = "approval.requested";
    const repository = new PostgresMissionRepository(db);
    await expect(repository.createApproval({
      missionId: "mission-1", taskId: "task-1", userId: "user-1",
      requestedPayloadHash: "a".repeat(64)
    })).rejects.toThrow("simulated event insert failure");
    expect(db.transactionCount).toBe(1);
    expect(db.rollbackCount).toBe(1);
    expect(db.calls.every((call) => call.inTransaction)).toBe(true);
  });

  it("writes an approval decision and all state changes in one transaction", async () => {
    const db = new RecordingExecutor();
    const repository = new PostgresMissionRepository(db);
    const approval = await repository.decideApproval({
      approvalId: "approval-1", userId: "user-1",
      decision: "approved", expectedStatus: "pending"
    });
    expect(approval.status).toBe("approved");
    expect(approval.approvedBy).toBe("user-1");
    expect(db.transactionCount).toBe(1);
    expect(db.calls).toHaveLength(6);
    expect(db.calls.every((call) => call.inTransaction)).toBe(true);
    expect(db.calls[0]?.sql).toContain("update nexus.approvals");
    expect(db.calls[1]?.sql).toContain("update nexus.missions");
    expect(db.calls[2]?.sql).toContain("update nexus.tasks");
    expect(db.calls.some((call) => call.params.includes("approval.approved"))).toBe(true);
  });


  it("does not update an approval task when its mission is not waiting", async () => {
    const db = new RecordingExecutor();
    // Simulate an inconsistent aggregate: approval exists but mission is still running.
    (missionRow as { status: string }).status = "running";
    const repository = new PostgresMissionRepository(db);
    await expect(repository.decideApproval({
      approvalId: "approval-1", userId: "user-1",
      decision: "approved", expectedStatus: "pending"
    })).rejects.toThrow("mission is not waiting for approval");
    expect(db.rollbackCount).toBe(1);
    expect(db.calls.some((call) => call.sql.includes("update nexus.tasks"))).toBe(false);
    expect(db.calls).toHaveLength(2);
    (missionRow as { status: string }).status = "waiting_approval";
  });

  it("propagates a decision-audit failure so all approval state changes can roll back", async () => {
    const db = new RecordingExecutor();
    db.failOnEventType = "approval.rejected";
    const repository = new PostgresMissionRepository(db);
    await expect(repository.decideApproval({
      approvalId: "approval-1", userId: "user-1",
      decision: "rejected", reason: "Not authorized", expectedStatus: "pending"
    })).rejects.toThrow("simulated event insert failure");
    expect(db.transactionCount).toBe(1);
    expect(db.rollbackCount).toBe(1);
    expect(db.calls.every((call) => call.inTransaction)).toBe(true);
  });

  it("rejects malformed payload hashes before issuing SQL", async () => {
    const db = new RecordingExecutor();
    const repository = new PostgresMissionRepository(db);
    await expect(repository.createApproval({
      missionId: "mission-1", taskId: "task-1", userId: "user-1",
      requestedPayloadHash: "not-a-sha256-hash"
    })).rejects.toThrow("lowercase SHA-256 digest");
    expect(db.calls).toHaveLength(0);
    expect(db.transactionCount).toBe(0);
  });
});
