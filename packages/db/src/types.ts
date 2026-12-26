export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type PersistedMissionStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type PersistedTaskStatus =
  | "pending"
  | "running"
  | "retry_wait"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";

/**
 * A serializable task definition. Runtime callbacks are deliberately excluded:
 * workers resolve taskType through a trusted executor registry.
 */
export interface PersistedTaskDefinition {
  key: string;
  title: string;
  taskType: string;
  payload: Record<string, JsonValue>;
  dependsOn: string[];
  requiresApproval: boolean;
  maxAttempts: number;
}

export interface CreateMissionInput {
  id?: string;
  userId: string;
  goal: string;
  metadata?: Record<string, JsonValue>;
  tasks: PersistedTaskDefinition[];
}

export interface PersistedMission {
  id: string;
  userId: string;
  goal: string;
  status: PersistedMissionStatus;
  version: number;
  metadata: Record<string, JsonValue>;
  createdAt: string;
  updatedAt: string;
}

export interface PersistedTask {
  id: string;
  missionId: string;
  key: string;
  title: string;
  taskType: string;
  payload: Record<string, JsonValue>;
  dependsOn: string[];
  requiresApproval: boolean;
  status: PersistedTaskStatus;
  attempts: number;
  maxAttempts: number;
  output?: JsonValue;
  error?: string;
  availableAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface MissionEvent {
  id: string;
  missionId: string;
  taskId?: string;
  eventType: string;
  payload: Record<string, JsonValue>;
  createdAt: string;
}

export interface ApprovalRecord {
  id: string;
  missionId: string;
  taskId: string;
  userId: string;
  requestedPayloadHash: string;
  status: ApprovalStatus;
  decisionReason?: string;
  approvedBy?: string;
  expiresAt?: string;
  decidedAt?: string;
  createdAt: string;
}

export interface ClaimedTask {
  task: PersistedTask;
  workerId: string;
  leaseExpiresAt: string;
  heartbeatAt: string;
  leaseGeneration: number;
  /** Stable across retries; use as the idempotency key for external side effects. */
  idempotencyKey: string;
}

export interface TaskLeaseHeartbeat {
  taskId: string;
  workerId: string;
  leaseExpiresAt: string;
  heartbeatAt: string;
  leaseGeneration: number;
}

export interface MissionAggregate {
  mission: PersistedMission;
  tasks: PersistedTask[];
  events: MissionEvent[];
  approvals: ApprovalRecord[];
}

/** Throws if a value cannot be safely persisted as JSON. */
export function assertJsonValue(value: unknown, path = "$", seen = new WeakSet<object>()): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`Non-finite number at ${path}.`);
    return;
  }
  if (typeof value !== "object") throw new TypeError(`Unsupported JSON value at ${path}.`);
  if (seen.has(value)) throw new TypeError(`Circular reference at ${path}.`);
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`, seen));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`Only plain objects are allowed at ${path}.`);
    }
    for (const [key, item] of Object.entries(value)) {
      assertJsonValue(item, `${path}.${key}`, seen);
    }
  }
  seen.delete(value);
}

export function validateMissionInput(input: CreateMissionInput): void {
  if (!input.userId.trim()) throw new TypeError("userId is required.");
  if (!input.goal.trim()) throw new TypeError("goal is required.");
  if (input.goal.length > 8_000) throw new TypeError("goal must be at most 8000 characters.");
  if (input.tasks.length < 1 || input.tasks.length > 100) {
    throw new TypeError("A mission must contain between 1 and 100 tasks.");
  }
  const keys = new Set(input.tasks.map((task) => task.key));
  if (keys.size !== input.tasks.length) throw new TypeError("Task keys must be unique within a mission.");
  for (const task of input.tasks) {
    if (!task.key.trim() || !task.title.trim() || !task.taskType.trim()) {
      throw new TypeError("Every task requires a key, title, and taskType.");
    }
    if (task.key.length > 128 || task.title.length > 256 || task.taskType.length > 128) {
      throw new TypeError(`Task '${task.key}' exceeds a field length limit.`);
    }
    if (!Number.isInteger(task.maxAttempts) || task.maxAttempts < 1) {
      throw new TypeError(`Task '${task.key}' maxAttempts must be a positive integer.`);
    }
    for (const dependency of task.dependsOn) {
      if (!keys.has(dependency)) throw new TypeError(`Task '${task.key}' has unknown dependency '${dependency}'.`);
      if (dependency === task.key) throw new TypeError(`Task '${task.key}' cannot depend on itself.`);
    }
    assertJsonValue(task.payload, `tasks.${task.key}.payload`);
  }

  // A dependency cycle would leave every task in that cycle permanently blocked.
  const byKey = new Map(input.tasks.map((task) => [task.key, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visiting.has(key)) throw new TypeError(`Task dependencies contain a cycle involving '${key}'.`);
    if (visited.has(key)) return;
    visiting.add(key);
    for (const dependency of byKey.get(key)!.dependsOn) visit(dependency);
    visiting.delete(key);
    visited.add(key);
  };
  for (const task of input.tasks) visit(task.key);

  assertJsonValue(input.metadata ?? {}, "metadata");
}
