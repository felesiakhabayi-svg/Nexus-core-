import type { JsonValue } from "./types.js";
import type { TransactionalSqlExecutor } from "./postgres-repository.js";

export type TaskActionStatus = "prepared" | "executing" | "succeeded" | "unknown";

export interface TaskActionRecord {
  id: string;
  taskId: string;
  actionKey: string;
  payloadHash: string;
  providerIdempotencyKey: string;
  status: TaskActionStatus;
  leaseGeneration: number;
  providerReference?: string;
  result?: JsonValue;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

type ActionRow = {
  id: string; task_id: string; action_key: string; payload_hash: string;
  provider_idempotency_key: string; status: TaskActionStatus; lease_generation: number | string;
  provider_reference: string | null; result: JsonValue | null; last_error: string | null;
  created_at: Date | string; updated_at: Date | string;
};

const COLUMNS = "id,task_id,action_key,payload_hash,provider_idempotency_key,status,lease_generation,provider_reference,result,last_error,created_at,updated_at";
const iso = (value: Date | string) => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function mapAction(row: ActionRow): TaskActionRecord {
  return {
    id: row.id, taskId: row.task_id, actionKey: row.action_key, payloadHash: row.payload_hash,
    providerIdempotencyKey: row.provider_idempotency_key, status: row.status,
    leaseGeneration: Number(row.lease_generation),
    ...(row.provider_reference === null ? {} : { providerReference: row.provider_reference }),
    ...(row.result === null ? {} : { result: row.result }),
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at)
  };
}

function validate(input: { taskId: string; actionKey: string; payloadHash: string; providerIdempotencyKey: string; workerId: string; leaseGeneration: number }): void {
  if (!input.taskId.trim() || !input.workerId.trim()) throw new TypeError("taskId and workerId are required.");
  if (!input.actionKey.trim() || input.actionKey.length > 200) throw new TypeError("actionKey must contain 1 to 200 characters.");
  if (!/^[a-f0-9]{64}$/.test(input.payloadHash)) throw new TypeError("payloadHash must be a lowercase SHA-256 hex digest.");
  if (!input.providerIdempotencyKey.trim() || input.providerIdempotencyKey.length > 255) throw new TypeError("providerIdempotencyKey must contain 1 to 255 characters.");
  if (!Number.isInteger(input.leaseGeneration) || input.leaseGeneration < 1) throw new TypeError("leaseGeneration must be a positive integer.");
}

export class TaskActionConflictError extends Error {
  constructor(message: string) { super(message); this.name = "TaskActionConflictError"; }
}

/**
 * Provider-neutral ledger. Every transition is durable and fenced by the task's
 * current lease. "unknown" is deliberately not executable until reconciled.
 */
export class PostgresTaskActionRepository {
  constructor(private readonly db: TransactionalSqlExecutor) {}

  async prepare(input: {
    taskId: string; actionKey: string; payloadHash: string; providerIdempotencyKey: string;
    workerId: string; leaseGeneration: number;
  }): Promise<TaskActionRecord> {
    validate(input);
    return this.db.transaction(async tx => {
      const lease = (await tx.query<{ id: string }>(
        "select id from nexus.tasks where id=$1 and status='running' and lease_owner=$2 and lease_generation=$3 and lease_expires_at>now() for update",
        [input.taskId, input.workerId, input.leaseGeneration]
      )).rows[0];
      if (!lease) throw new TaskActionConflictError("Cannot prepare an action without the current live task lease.");

      await tx.query(
        `insert into nexus.task_actions (task_id,action_key,payload_hash,provider_idempotency_key,status,lease_generation)
         values ($1,$2,$3,$4,'prepared',$5) on conflict (task_id,action_key) do nothing`,
        [input.taskId, input.actionKey, input.payloadHash, input.providerIdempotencyKey, input.leaseGeneration]
      );
      let row = (await tx.query<ActionRow>(
        `select ${COLUMNS} from nexus.task_actions where task_id=$1 and action_key=$2 for update`,
        [input.taskId, input.actionKey]
      )).rows[0];
      if (!row) throw new Error("Action ledger insert returned no row.");
      if (row.payload_hash !== input.payloadHash || row.provider_idempotency_key !== input.providerIdempotencyKey) {
        throw new TaskActionConflictError("Action key was reused with a different payload or provider idempotency key.");
      }

      if (row.status === "executing" && Number(row.lease_generation) !== input.leaseGeneration) {
        row = (await tx.query<ActionRow>(
          `update nexus.task_actions set status='unknown',last_error='Previous worker lease ended while provider outcome was unconfirmed.',updated_at=now()
           where id=$1 returning ${COLUMNS}`, [row.id]
        )).rows[0]!;
        await tx.query(
          "insert into nexus.mission_events (mission_id,task_id,event_type,payload) select mission_id,$1,'action.outcome_unknown',$2 from nexus.tasks where id=$1",
          [input.taskId, { actionKey: input.actionKey, previousLeaseGeneration: Number(row.lease_generation), currentLeaseGeneration: input.leaseGeneration }]
        );
        return mapAction(row);
      }

      if (row.status === "prepared") {
        row = (await tx.query<ActionRow>(
          `update nexus.task_actions set lease_generation=$2,updated_at=now() where id=$1 returning ${COLUMNS}`,
          [row.id, input.leaseGeneration]
        )).rows[0]!;
      }
      return mapAction(row);
    });
  }

  async begin(input: { taskId: string; actionKey: string; workerId: string; leaseGeneration: number }): Promise<TaskActionRecord> {
    if (!input.workerId.trim() || !Number.isInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
      throw new TypeError("A valid workerId and leaseGeneration are required.");
    }
    return this.db.transaction(async tx => {
      const row = (await tx.query<ActionRow>(
        `update nexus.task_actions a set status='executing',lease_generation=$4,updated_at=now()
         where a.task_id=$1 and a.action_key=$2 and a.status='prepared'
           and exists(select 1 from nexus.tasks t where t.id=a.task_id and t.status='running'
             and t.lease_owner=$3 and t.lease_generation=$4 and t.lease_expires_at>now())
         returning ${COLUMNS}`,
        [input.taskId, input.actionKey, input.workerId, input.leaseGeneration]
      )).rows[0];
      if (!row) throw new TaskActionConflictError("Action is not prepared or the task lease is no longer current.");
      await tx.query(
        "insert into nexus.mission_events (mission_id,task_id,event_type,payload) select mission_id,$1,'action.started',$2 from nexus.tasks where id=$1",
        [input.taskId, { actionKey: input.actionKey, leaseGeneration: input.leaseGeneration }]
      );
      return mapAction(row);
    });
  }

  async succeed(input: {
    taskId: string; actionKey: string; workerId: string; leaseGeneration: number;
    result: JsonValue; providerReference?: string;
  }): Promise<TaskActionRecord> {
    if (!input.workerId.trim() || !Number.isInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
      throw new TypeError("A valid workerId and leaseGeneration are required.");
    }
    return this.db.transaction(async tx => {
      // Lock the task row so a concurrent lease reclaim cannot race the receipt write.
      const lease = (await tx.query<{ id: string }>(
        "select id from nexus.tasks where id=$1 and status='running' and lease_owner=$2 and lease_generation=$3 and lease_expires_at>now() for update",
        [input.taskId, input.workerId, input.leaseGeneration]
      )).rows[0];
      if (!lease) throw new TaskActionConflictError("Cannot record success without the current live task lease.");
      const row = (await tx.query<ActionRow>(
        `update nexus.task_actions set status='succeeded',result=$4::jsonb,provider_reference=$5,
           last_error=null,updated_at=now()
         where task_id=$1 and action_key=$2 and lease_generation=$3 and status='executing'
         returning ${COLUMNS}`,
        [input.taskId, input.actionKey, input.leaseGeneration, JSON.stringify(input.result), input.providerReference ?? null]
      )).rows[0];
      if (!row) throw new TaskActionConflictError("Cannot record success: action is not executing under this lease generation.");
      await tx.query(
        "insert into nexus.mission_events (mission_id,task_id,event_type,payload) select mission_id,$1,'action.succeeded',$2 from nexus.tasks where id=$1",
        [input.taskId, { actionKey: input.actionKey, leaseGeneration: input.leaseGeneration, providerReference: input.providerReference ?? null }]
      );
      return mapAction(row);
    });
  }

  async markUnknown(input: { taskId: string; actionKey: string; leaseGeneration: number; error: string }): Promise<TaskActionRecord> {
    if (!input.error.trim()) throw new TypeError("error is required.");
    return this.db.transaction(async tx => {
      const row = (await tx.query<ActionRow>(
        `update nexus.task_actions set status='unknown',last_error=$4,updated_at=now()
         where task_id=$1 and action_key=$2 and lease_generation=$3 and status='executing'
         returning ${COLUMNS}`,
        [input.taskId, input.actionKey, input.leaseGeneration, input.error]
      )).rows[0];
      if (!row) throw new TaskActionConflictError("Cannot mark unknown: action is not executing under this lease generation.");
      await tx.query(
        "insert into nexus.mission_events (mission_id,task_id,event_type,payload) select mission_id,$1,'action.outcome_unknown',$2 from nexus.tasks where id=$1",
        [input.taskId, { actionKey: input.actionKey, error: input.error }]
      );
      return mapAction(row);
    });
  }

  async listUnknown(input: { userId?: string; limit?: number } = {}): Promise<TaskActionRecord[]> {
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("limit must be an integer from 1 to 100.");
    }
    if (input.userId !== undefined && !input.userId.trim()) {
      throw new TypeError("userId cannot be blank.");
    }
    const rows = await this.db.query<ActionRow>(
      `select a.${COLUMNS.replaceAll(",", ",a.")} from nexus.task_actions a
       join nexus.tasks t on t.id=a.task_id
       join nexus.missions m on m.id=t.mission_id
       where a.status='unknown' and ($1::uuid is null or m.user_id=$1)
       order by a.updated_at asc, a.id asc limit $2`,
      [input.userId ?? null, limit]
    );
    return rows.rows.map(mapAction);
  }

  /** Only call after provider lookup proves success or proves no side effect occurred. */
  async resolveUnknown(input: {
    taskId: string; actionKey: string; resolution: "succeeded" | "not_executed";
    result?: JsonValue; providerReference?: string; reason: string;
  }): Promise<TaskActionRecord> {
    if (!input.reason.trim()) throw new TypeError("A reconciliation reason is required.");
    if (input.resolution === "succeeded" && input.result === undefined) {
      throw new TypeError("A provider result is required when resolving as succeeded.");
    }
    return this.db.transaction(async tx => {
      const status = input.resolution === "succeeded" ? "succeeded" : "prepared";
      const row = (await tx.query<ActionRow>(
        `update nexus.task_actions set status=$3,result=case when $3='succeeded' then $4::jsonb else null end,
           provider_reference=$5,last_error=null,updated_at=now()
         where task_id=$1 and action_key=$2 and status='unknown' returning ${COLUMNS}`,
        [input.taskId, input.actionKey, status, input.result === undefined ? null : JSON.stringify(input.result), input.providerReference ?? null]
      )).rows[0];
      if (!row) throw new TaskActionConflictError("Only an unknown action can be reconciled.");
      await tx.query(
        "insert into nexus.mission_events (mission_id,task_id,event_type,payload) select mission_id,$1,'action.reconciled',$2 from nexus.tasks where id=$1",
        [input.taskId, { actionKey: input.actionKey, resolution: input.resolution, reason: input.reason }]
      );
      return mapAction(row);
    });
  }
}
