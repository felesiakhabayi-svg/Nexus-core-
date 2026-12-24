import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { PostgresMissionRepository, PostgresTaskActionRepository, type SqlConnection, type SqlResult, type TransactionalSqlExecutor } from "../packages/db/src/index.js";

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
describe.skipIf(!databaseUrl)("PostgreSQL external action ledger", () => {
  const userId = "d0d7a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
  const pool = new Pool({ connectionString: databaseUrl });
  const executor = new PgExecutor(pool);
  const missions = new PostgresMissionRepository(executor);
  const actions = new PostgresTaskActionRepository(executor);

  beforeAll(async () => {
    await pool.query("insert into auth.users (id) values ($1) on conflict (id) do nothing", [userId]);
  });
  beforeEach(async () => {
    await pool.query("delete from nexus.missions");
  });
  afterAll(async () => {
    await pool.query("delete from auth.users where id=$1", [userId]);
    await pool.end();
  });

  async function claimedTask(key: string) {
    const mission = await missions.createMission({
      userId, goal: "Test action ledger recovery",
      tasks: [{ key, title: key, taskType: "test.external", payload: {}, dependsOn: [], requiresApproval: false, maxAttempts: 3 }]
    });
    const claim = await missions.claimNextTask({ workerId: "worker-a", leaseDurationSeconds: 60 });
    expect(claim?.task.missionId).toBe(mission.mission.id);
    return { mission, claim: claim! };
  }

  const input = (taskId: string, leaseGeneration: number, workerId = "worker-a") => ({
    taskId, workerId, leaseGeneration, actionKey: "create-report",
    payloadHash: "a".repeat(64), providerIdempotencyKey: `nexus-provider-${taskId}`
  });

  it("records intent before execution and returns the existing success receipt", async () => {
    const { claim } = await claimedTask("success");
    const prepared = await actions.prepare(input(claim.task.id, claim.leaseGeneration));
    expect(prepared.status).toBe("prepared");
    const executing = await actions.begin({ taskId: claim.task.id, actionKey: "create-report", workerId: "worker-a", leaseGeneration: claim.leaseGeneration });
    expect(executing.status).toBe("executing");
    const succeeded = await actions.succeed({ taskId: claim.task.id, actionKey: "create-report", workerId: "worker-a", leaseGeneration: claim.leaseGeneration, result: { fileId: "file-1" }, providerReference: "file-1" });
    expect(succeeded.status).toBe("succeeded");
    const replay = await actions.prepare(input(claim.task.id, claim.leaseGeneration));
    expect(replay.status).toBe("succeeded");
    expect(replay.result).toEqual({ fileId: "file-1" });
  });

  it("rejects a success receipt from an expired worker lease", async () => {
    const { claim } = await claimedTask("stale-success");
    await actions.prepare(input(claim.task.id, claim.leaseGeneration));
    await actions.begin({ taskId: claim.task.id, actionKey: "create-report", workerId: "worker-a", leaseGeneration: claim.leaseGeneration });
    await pool.query("update nexus.tasks set lease_expires_at=now()-interval '1 second' where id=$1", [claim.task.id]);
    await expect(actions.succeed({
      taskId: claim.task.id, actionKey: "create-report", workerId: "worker-a",
      leaseGeneration: claim.leaseGeneration, result: { fileId: "stale-file" }
    })).rejects.toThrow("current live task lease");
    const recovered = await missions.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(recovered?.task.id).toBe(claim.task.id);
    await missions.failClaimedTask({
      taskId: claim.task.id, workerId: "worker-b", leaseGeneration: recovered!.leaseGeneration,
      error: "Cleanup after stale lease regression test.", retryable: false, retryDelaySeconds: 0
    });
  });

  it("resumes a prepared action after a crash before the provider call", async () => {
    const { claim } = await claimedTask("prepared-recovery");
    await actions.prepare(input(claim.task.id, claim.leaseGeneration));
    await pool.query("update nexus.tasks set lease_expires_at=now()-interval '1 second' where id=$1", [claim.task.id]);
    const recovered = await missions.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(recovered?.task.id).toBe(claim.task.id);
    const prepared = await actions.prepare(input(claim.task.id, recovered!.leaseGeneration, "worker-b"));
    expect(prepared.status).toBe("prepared");
    expect(prepared.leaseGeneration).toBe(recovered!.leaseGeneration);
    const executing = await actions.begin({ taskId: claim.task.id, actionKey: "create-report", workerId: "worker-b", leaseGeneration: recovered!.leaseGeneration });
    expect(executing.status).toBe("executing");
  });

  it("converts an interrupted executing action to unknown and blocks replay", async () => {
    const { claim } = await claimedTask("unknown-recovery");
    await actions.prepare(input(claim.task.id, claim.leaseGeneration));
    await actions.begin({ taskId: claim.task.id, actionKey: "create-report", workerId: "worker-a", leaseGeneration: claim.leaseGeneration });
    await pool.query("update nexus.tasks set lease_expires_at=now()-interval '1 second' where id=$1", [claim.task.id]);
    const recovered = await missions.claimNextTask({ workerId: "worker-b", leaseDurationSeconds: 60 });
    expect(recovered?.task.id).toBe(claim.task.id);
    const unknown = await actions.prepare(input(claim.task.id, recovered!.leaseGeneration, "worker-b"));
    expect(unknown.status).toBe("unknown");
    const unresolved = await actions.listUnknown({ userId, limit: 10 });
    expect(unresolved.some(action => action.taskId === claim.task.id && action.actionKey === "create-report")).toBe(true);
    expect(await missions.claimNextTask({ workerId: "worker-c", leaseDurationSeconds: 60 })).toBeNull();
    await expect(actions.begin({ taskId: claim.task.id, actionKey: "create-report", workerId: "worker-b", leaseGeneration: recovered!.leaseGeneration })).rejects.toThrow("not prepared");
    const resolved = await actions.resolveUnknown({
      taskId: claim.task.id, actionKey: "create-report", resolution: "succeeded",
      result: { fileId: "provider-found-file" }, providerReference: "provider-found-file",
      reason: "Provider lookup confirmed the original create request succeeded."
    });
    expect(resolved.status).toBe("succeeded");
    await pool.query("update nexus.tasks set lease_expires_at=now()-interval '1 second' where id=$1", [claim.task.id]);
    const resumed = await missions.claimNextTask({ workerId: "worker-c", leaseDurationSeconds: 60 });
    expect(resumed?.task.id).toBe(claim.task.id);
    expect(resumed?.task.attempts).toBe(3);
  });

  it("rejects action-key reuse with a changed payload or provider key", async () => {
    const { claim } = await claimedTask("payload-conflict");
    await actions.prepare(input(claim.task.id, claim.leaseGeneration));
    await expect(actions.prepare({
      ...input(claim.task.id, claim.leaseGeneration), payloadHash: "b".repeat(64)
    })).rejects.toThrow("different payload");
  });
});
