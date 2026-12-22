import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import {
  PostgresMissionRepository,
  type SqlConnection,
  type SqlResult,
  type TransactionalSqlExecutor
} from "../packages/db/src/index.js";

class PgExecutor implements TransactionalSqlExecutor {
  constructor(private readonly pool: Pool) {}

  async query<Row extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []): Promise<SqlResult<Row>> {
    const result = await this.pool.query(sql, [...params]) as QueryResult<Row>;
    return { rows: result.rows };
  }

  async transaction<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("begin");
      const connection: SqlConnection = {
        query: async <Row extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []) => {
          const result = await client.query(sql, [...params]) as QueryResult<Row>;
          return { rows: result.rows };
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
    const loaded = await repository.getMission(aggregate.mission.id, userId);
    expect(loaded?.mission.goal).toBe("Verify durable NEXUS mission persistence");
    expect(loaded?.tasks[0]?.payload).toEqual({ check: "round-trip" });

    const running = await repository.transitionMission({
      missionId: aggregate.mission.id,
      expectedVersion: aggregate.mission.version,
      status: "running"
    });
    expect(running.status).toBe("running");
    expect(running.version).toBe(aggregate.mission.version + 1);

    const waiting = await repository.transitionTask({
      taskId: task.id,
      expectedStatus: "pending",
      status: "waiting_approval"
    });
    expect(waiting.status).toBe("waiting_approval");

    const approval = await repository.createApproval({
      missionId: aggregate.mission.id,
      taskId: task.id,
      userId,
      requestedPayloadHash: "a".repeat(64)
    });
    expect(approval.status).toBe("pending");

    const decided = await repository.decideApproval({
      approvalId: approval.id,
      userId,
      decision: "approved",
      reason: "Integration test approval",
      expectedStatus: "pending"
    });
    expect(decided.status).toBe("approved");

    const finalState = await repository.getMission(aggregate.mission.id, userId);
    expect(finalState?.approvals[0]?.status).toBe("approved");
    expect(finalState?.events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["mission.created", "mission.status_changed", "task.status_changed", "approval.requested", "approval.approved"])
    );
    expect(await repository.getMission(aggregate.mission.id, "ffffffff-ffff-4fff-8fff-ffffffffffff")).toBeNull();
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
});
