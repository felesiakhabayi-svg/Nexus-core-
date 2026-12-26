import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import {
  PostgresMissionRepository,
  hashJsonPayload,
  type SqlConnection,
  type SqlResult,
  type TransactionalSqlExecutor
} from "../packages/db/src/index.js";

class PgExecutor implements TransactionalSqlExecutor {
  constructor(private readonly pool: Pool) {}

  async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<SqlResult<Row>> {
    const result = await this.pool.query(sql, [...params]);
    return { rows: result.rows as unknown as Row[] };
  }

  async transaction<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("begin");
      const connection: SqlConnection = {
        query: async <Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<SqlResult<Row>> => {
          const result = await client.query(sql, [...params]);
          return { rows: result.rows as unknown as Row[] };
        }
      };
      const value = await work(connection);
      await client.query("commit");
      return value;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
}

const databaseUrl = process.env.DATABASE_URL;
const integration = describe.skipIf(!databaseUrl)("PostgreSQL adapter against real PostgreSQL", () => {
  const userId = "d0d7a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
  const pool = new Pool({ connectionString: databaseUrl });
  const repository = new PostgresMissionRepository(new PgExecutor(pool));

  beforeAll(async () => {
    await pool.query("insert into auth.users (id) values ($1) on conflict (id) do nothing", [userId]);
  });

  afterAll(async () => {
    await pool.query("delete from auth.users where id = $1", [userId]);
    await pool.end();
  });

  it("persists mission, task, transitions, approvals and audit events", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify durable NEXUS mission persistence",
      metadata: { source: "postgres-integration" },
      tasks: [{
        key: "verify",
        title: "Verify database round trip",
        taskType: "test.verify",
        payload: { check: "round-trip" },
        dependsOn: [],
        requiresApproval: true,
        maxAttempts: 3
      }]
    });

    expect(aggregate.mission.id).toBeTruthy();
    expect(aggregate.tasks).toHaveLength(1);
    expect(aggregate.events.map((event) => event.eventType)).toContain("mission.created");

    const task = aggregate.tasks[0]!;
    // The worker must not execute an approval-required task before an owner decision.
    expect(await repository.claimNextTask({ workerId: "pre-approval-worker", leaseDurationSeconds: 60 })).toBeNull();
    const loaded = await repository.getMission(aggregate.mission.id, userId);
    expect(loaded?.mission.goal).toBe("Verify durable NEXUS mission persistence");
    expect(loaded?.tasks[0]?.payload).toEqual({ check: "round-trip" });

    const approval = await repository.requestApproval({
      missionId: aggregate.mission.id,
      taskId: task.id,
      userId
    });
    const approvalState = await repository.getMission(aggregate.mission.id, userId);
    expect(approvalState?.mission.status).toBe("waiting_approval");
    expect(approvalState?.tasks[0]?.status).toBe("waiting_approval");
    await expect(pool.query("update nexus.tasks set payload = $2 where id = $1", [task.id, { check: "tampered" }]))
      .rejects.toThrow("payload is immutable");
    await expect(repository.createApproval({ missionId: aggregate.mission.id, taskId: task.id, userId, requestedPayloadHash: "f".repeat(64) })).rejects.toThrow("task, mission, and owner must match");
    expect(approval.status).toBe("pending");

    const decided = await repository.decideApproval({
      approvalId: approval.id,
      userId,
      decision: "approved",
      reason: "Integration test approval",
      expectedStatus: "pending"
    });
    expect(decided.status).toBe("approved");

    const resumed = await repository.getMission(aggregate.mission.id, userId);
    expect(resumed?.mission.status).toBe("running");
    expect(resumed?.tasks[0]?.status).toBe("pending");
    const resumedClaim = await repository.claimNextTask({ workerId: "approval-resume-worker", leaseDurationSeconds: 60 });
    expect(resumedClaim?.task.id).toBe(task.id);

    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.approvals[0]?.status).toBe("approved");
    expect(finalState?.events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["mission.created", "mission.status_changed", "task.status_changed", "approval.requested", "approval.approved"])
    );
    expect(await repository.getMission(aggregate.mission.id, "ffffffff-ffff-4fff-8fff-ffffffffffff")).toBeNull();
  });

  it("terminates rejected approval work and never makes it claimable", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify rejected approval cannot execute",
      tasks: [{
        key: "restricted",
        title: "Approval-gated task",
        taskType: "test.restricted",
        payload: { action: "sensitive-change" },
        dependsOn: [],
        requiresApproval: true,
        maxAttempts: 2
      }]
    });
    const task = aggregate.tasks[0]!;
    await repository.transitionMission({
      missionId: aggregate.mission.id,
      expectedVersion: aggregate.mission.version,
      status: "waiting_approval"
    });
    await repository.transitionTask({
      taskId: task.id,
      expectedStatus: "pending",
      status: "waiting_approval"
    });
    const approval = await repository.createApproval({
      missionId: aggregate.mission.id,
      taskId: task.id,
      userId,
      requestedPayloadHash: hashJsonPayload(task.payload)
    });
    const rejected = await repository.decideApproval({
      approvalId: approval.id,
      userId,
      decision: "rejected",
      reason: "User declined the action",
      expectedStatus: "pending"
    });

    expect(rejected.status).toBe("rejected");
    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.mission.status).toBe("failed");
    expect(finalState?.tasks[0]?.status).toBe("failed");
    expect(finalState?.tasks[0]?.error).toBe("User declined the action");
    expect(await repository.claimNextTask({ workerId: "rejected-worker", leaseDurationSeconds: 60 })).toBeNull();
  });

  it("cancels pending and running tasks atomically and fences off the worker lease", async () => {
    const aggregate = await repository.createMission({
      userId, goal: "Verify safe mission cancellation",
      tasks: [
        { key: "active", title: "Active task", taskType: "test.active", payload: {}, dependsOn: [], requiresApproval: false, maxAttempts: 3 },
        { key: "queued", title: "Queued task", taskType: "test.queued", payload: {}, dependsOn: [], requiresApproval: false, maxAttempts: 3 }
      ]
    });
    const claimed = await repository.claimNextTask({ workerId: "cancel-test-worker", leaseDurationSeconds: 60 });
    expect(claimed).not.toBeNull();
    const cancelled = await repository.cancelMission({ missionId: aggregate.mission.id, userId });
    expect(cancelled.status).toBe("cancelled");
    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.tasks.map(task => task.status)).toEqual(["cancelled", "cancelled"]);
    expect(finalState?.events.map(event => event.eventType)).toContain("mission.cancelled");
    expect(await repository.claimNextTask({ workerId: "after-cancel-worker", leaseDurationSeconds: 60 })).toBeNull();
    await expect(repository.heartbeatTask({ taskId: claimed!.task.id, workerId: claimed!.workerId, leaseGeneration: claimed!.leaseGeneration, leaseDurationSeconds: 60 })).rejects.toThrow("Task lease lost");
  });

  it("rolls back approval decisions when the mission is not waiting for approval", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify approval cannot resume an inconsistent mission",
      tasks: [{
        key: "guarded",
        title: "Guarded task",
        taskType: "test.guarded",
        payload: {},
        dependsOn: [],
        requiresApproval: true,
        maxAttempts: 2
      }]
    });
    const task = aggregate.tasks[0]!;
    await repository.transitionTask({
      taskId: task.id,
      expectedStatus: "pending",
      status: "waiting_approval"
    });
    const approval = await repository.createApproval({
      missionId: aggregate.mission.id,
      taskId: task.id,
      userId,
      requestedPayloadHash: hashJsonPayload(task.payload)
    });

    await expect(repository.decideApproval({
      approvalId: approval.id,
      userId,
      decision: "approved",
      expectedStatus: "pending"
    })).rejects.toThrow("mission is not waiting for approval");

    const unchanged = await repository.getMission(aggregate.mission.id, userId);
    expect(unchanged?.mission.status).toBe("pending");
    expect(unchanged?.tasks[0]?.status).toBe("waiting_approval");
    expect(unchanged?.approvals[0]?.status).toBe("pending");
    expect(unchanged?.events.map((event) => event.eventType)).not.toContain("approval.approved");
  });

  it("rejects stale mission versions and duplicate task transitions", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify optimistic concurrency",
      tasks: [{
        key: "single",
        title: "Single transition",
        taskType: "test.concurrency",
        payload: {},
        dependsOn: [],
        requiresApproval: false,
        maxAttempts: 1
      }]
    });
    await repository.transitionMission({
      missionId: aggregate.mission.id,
      expectedVersion: aggregate.mission.version,
      status: "running"
    });
    await expect(repository.transitionMission({
      missionId: aggregate.mission.id,
      expectedVersion: aggregate.mission.version,
      status: "completed"
    })).rejects.toThrow("stale version");
    const task = aggregate.tasks[0]!;
    await repository.transitionTask({ taskId: task.id, expectedStatus: "pending", status: "running" });
    await expect(repository.transitionTask({
      taskId: task.id,
      expectedStatus: "pending",
      status: "completed"
    })).rejects.toThrow("stale status");
  });

  it("claims work once, fences stale workers, and completes only under the live lease", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify worker lease fencing",
      tasks: [{
        key: "leased",
        title: "Leased task",
        taskType: "test.lease",
        payload: {},
        dependsOn: [],
        requiresApproval: false,
        maxAttempts: 3
      }]
    });
    const claims = await Promise.all([
      repository.claimNextTask({ workerId: "worker-a", leaseDurationSeconds: 60 }),
      repository.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 })
    ]);
    const first = claims.find((claim) => claim !== null)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(first.task.attempts).toBe(1);
    expect(first.leaseGeneration).toBe(1);
    expect(first.idempotencyKey).toBe(first.task.id);

    await pool.query("update nexus.tasks set lease_expires_at = now() - interval '1 second' where id = $1", [first.task.id]);
    const second = await repository.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(second?.workerId).toBe("worker-b");
    expect(second?.task.attempts).toBe(2);
    expect(second?.leaseGeneration).toBe(2);

    await expect(repository.heartbeatTask({
      taskId: first.task.id,
      workerId: first.workerId,
      leaseGeneration: first.leaseGeneration,
      leaseDurationSeconds: 60
    })).rejects.toThrow("Task lease lost");
    await expect(repository.completeClaimedTask({
      taskId: first.task.id,
      workerId: first.workerId,
      leaseGeneration: first.leaseGeneration,
      output: { stale: true }
    })).rejects.toThrow("Task lease lost");

    const heartbeat = await repository.heartbeatTask({
      taskId: second!.task.id,
      workerId: second!.workerId,
      leaseGeneration: second!.leaseGeneration,
      leaseDurationSeconds: 60
    });
    expect(heartbeat.leaseGeneration).toBe(2);

    const completed = await repository.completeClaimedTask({
      taskId: second!.task.id,
      workerId: second!.workerId,
      leaseGeneration: second!.leaseGeneration,
      output: { verified: true }
    });
    expect(completed.status).toBe("completed");
    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.events.map((event) => event.eventType)).toContain("task.completed");
  });

  it("marks a crashed task failed after its final lease expires", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify exhausted crash recovery",
      tasks: [
        {
          key: "crash",
          title: "Crash repeatedly",
          taskType: "test.crash",
          payload: {},
          dependsOn: [],
          requiresApproval: false,
          maxAttempts: 2
        },
        {
          key: "after-crash",
          title: "Must remain blocked after terminal failure",
          taskType: "test.after-crash",
          payload: {},
          dependsOn: ["crash"],
          requiresApproval: false,
          maxAttempts: 2
        },
        {
          key: "independent",
          title: "Must not start after mission failure",
          taskType: "test.independent",
          payload: {},
          dependsOn: [],
          requiresApproval: false,
          maxAttempts: 2
        }
      ]
    });
    await pool.query(`update nexus.tasks
      set available_at = case when task_key = 'crash' then now() - interval '2 seconds' else now() - interval '1 second' end
      where mission_id = $1`, [aggregate.mission.id]);
    const first = await repository.claimNextTask({ workerId: "worker-a", leaseDurationSeconds: 60 });
    expect(first?.task.key).toBe("crash");
    expect(first?.task.attempts).toBe(1);
    await pool.query("update nexus.tasks set lease_expires_at = now() - interval '1 second' where id = $1", [first!.task.id]);
    const second = await repository.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(second?.task.attempts).toBe(2);
    await pool.query("update nexus.tasks set lease_expires_at = now() - interval '1 second' where id = $1", [second!.task.id]);

    expect(await repository.claimNextTask({ workerId: "worker-c", leaseDurationSeconds: 60 })).toBeNull();
    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.tasks.find((task) => task.key === "crash")?.status).toBe("failed");
    expect(finalState?.tasks.find((task) => task.key === "crash")?.attempts).toBe(2);
    expect(finalState?.tasks.find((task) => task.key === "after-crash")?.status).toBe("pending");
    expect(finalState?.tasks.find((task) => task.key === "independent")?.status).toBe("pending");
    expect(finalState?.mission.status).toBe("failed");
    expect(await repository.claimNextTask({ workerId: "no-more-work", leaseDurationSeconds: 60 })).toBeNull();
    expect(finalState?.events.map((event) => event.eventType)).toContain("task.lease_expired_exhausted");
    expect(finalState?.events.map((event) => event.eventType)).toContain("mission.reconciled");
  });


  it("reclaims a crashed prerequisite and resumes a multi-task mission", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Resume a multi-task mission after a worker crash",
      tasks: [
        { key: "prepare", title: "Prepare", taskType: "test.prepare", payload: {}, dependsOn: [], requiresApproval: false, maxAttempts: 2 },
        { key: "finish", title: "Finish", taskType: "test.finish", payload: {}, dependsOn: ["prepare"], requiresApproval: false, maxAttempts: 2 }
      ]
    });
    const first = await repository.claimNextTask({ workerId: "worker-crashed", leaseDurationSeconds: 60 });
    expect(first?.task.key).toBe("prepare");
    await pool.query("update nexus.tasks set lease_expires_at = now() - interval '1 second' where id = $1", [first!.task.id]);

    const recovered = await repository.claimNextTask({ workerId: "worker-recovery", leaseDurationSeconds: 60 });
    expect(recovered?.task.key).toBe("prepare");
    expect(recovered?.task.attempts).toBe(2);
    expect(recovered?.leaseGeneration).toBe(2);

    await repository.completeClaimedTask({
      taskId: recovered!.task.id,
      workerId: recovered!.workerId,
      leaseGeneration: recovered!.leaseGeneration,
      output: { recovered: true }
    });
    const next = await repository.claimNextTask({ workerId: "worker-recovery", leaseDurationSeconds: 60 });
    expect(next?.task.key).toBe("finish");
    await repository.completeClaimedTask({
      taskId: next!.task.id,
      workerId: next!.workerId,
      leaseGeneration: next!.leaseGeneration,
      output: { done: true }
    });

    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.tasks.map((task) => task.status)).toEqual(["completed", "completed"]);
    expect(finalState?.mission.status).toBe("completed");
    expect(finalState?.events.map((event) => event.eventType)).toContain("mission.reconciled");
  });

  it("does not claim a dependent task until its prerequisite completes", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify dependency-aware task claiming",
      tasks: [
        { key: "first", title: "First", taskType: "test.first", payload: {}, dependsOn: [], requiresApproval: false, maxAttempts: 2 },
        { key: "second", title: "Second", taskType: "test.second", payload: {}, dependsOn: ["first"], requiresApproval: false, maxAttempts: 2 }
      ]
    });
    const first = await repository.claimNextTask({ workerId: "worker-a", leaseDurationSeconds: 60 });
    expect(first?.task.key).toBe("first");
    expect(await repository.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 })).toBeNull();
    await repository.completeClaimedTask({
      taskId: first!.task.id,
      workerId: first!.workerId,
      leaseGeneration: first!.leaseGeneration,
      output: { ok: true }
    });
    const second = await repository.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(second?.task.key).toBe("second");
    expect(second?.task.missionId).toBe(aggregate.mission.id);
  });


  it("schedules retryable worker failures and stops after the configured attempt limit", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify worker retry transitions",
      tasks: [{
        key: "retry",
        title: "Retryable task",
        taskType: "test.retry",
        payload: {},
        dependsOn: [],
        requiresApproval: false,
        maxAttempts: 2
      }]
    });
    const first = await repository.claimNextTask({ workerId: "worker-a", leaseDurationSeconds: 60 });
    const retry = await repository.failClaimedTask({
      taskId: first!.task.id,
      workerId: first!.workerId,
      leaseGeneration: first!.leaseGeneration,
      error: "Temporary upstream failure",
      retryDelaySeconds: 0
    });
    expect(retry.status).toBe("retry_wait");
    const second = await repository.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    const failed = await repository.failClaimedTask({
      taskId: second!.task.id,
      workerId: second!.workerId,
      leaseGeneration: second!.leaseGeneration,
      error: "Failure after retry"
    });
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBe(2);
    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["task.retry_scheduled", "task.failed"])
    );
  });

  it("marks explicitly non-retryable failures terminal before the attempt limit", async () => {
    const aggregate = await repository.createMission({
      userId,
      goal: "Verify permanent worker errors do not retry",
      tasks: [{
        key: "permanent",
        title: "Permanent failure",
        taskType: "test.permanent",
        payload: {},
        dependsOn: [],
        requiresApproval: false,
        maxAttempts: 3
      }]
    });
    const claim = await repository.claimNextTask({ workerId: "worker-permanent", leaseDurationSeconds: 60 });
    const failed = await repository.failClaimedTask({
      taskId: claim!.task.id,
      workerId: claim!.workerId,
      leaseGeneration: claim!.leaseGeneration,
      error: "Invalid task configuration",
      retryable: false
    });
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBe(1);
    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.events.map((event) => event.eventType)).toContain("task.failed");
    expect(finalState?.events.map((event) => event.eventType)).not.toContain("task.retry_scheduled");
  });

});
