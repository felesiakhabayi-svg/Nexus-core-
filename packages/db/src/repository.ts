import type {
  ApprovalRecord,
  ClaimedTask,
  TaskLeaseHeartbeat,
  CreateMissionInput,
  MissionAggregate,
  MissionEvent,
  PersistedMission,
  PersistedMissionStatus,
  PersistedTask,
  PersistedTaskStatus,
  JsonValue
} from "./types.js";

/**
 * Persistence port for NEXUS CORE.
 *
 * Implementations must make each method atomic. In particular, createMission
 * must insert the mission, its task definitions, and the initial event in one
 * transaction. Status updates must use expectedVersion/expectedStatus to avoid
 * silently overwriting a concurrent worker's changes.
 */
export interface MissionRepository {
  createMission(input: CreateMissionInput): Promise<MissionAggregate>;
  getMission(missionId: string, userId: string): Promise<MissionAggregate | null>;
  cancelMission(input: { missionId: string; userId: string }): Promise<PersistedMission>;
  appendEvent(input: {
    missionId: string;
    taskId?: string;
    eventType: string;
    payload?: Record<string, JsonValue>;
  }): Promise<MissionEvent>;
  transitionMission(input: {
    missionId: string;
    expectedVersion: number;
    status: PersistedMissionStatus;
  }): Promise<PersistedMission>;
  transitionTask(input: {
    taskId: string;
    expectedStatus: PersistedTaskStatus;
    status: PersistedTaskStatus;
    attempts?: number;
    output?: JsonValue;
    error?: string | null;
    availableAt?: string;
  }): Promise<PersistedTask>;
  /** Atomically claim one dependency-ready task, reclaiming expired leases safely. */
  claimNextTask(input: {
    workerId: string;
    leaseDurationSeconds: number;
  }): Promise<ClaimedTask | null>;
  /** Extend a live lease. Expired or superseded workers cannot renew it. */
  heartbeatTask(input: {
    taskId: string;
    workerId: string;
    leaseGeneration: number;
    leaseDurationSeconds: number;
  }): Promise<TaskLeaseHeartbeat>;
  /** Complete only while this worker still owns the unexpired fencing token. */
  completeClaimedTask(input: {
    taskId: string;
    workerId: string;
    leaseGeneration: number;
    output: JsonValue;
  }): Promise<PersistedTask>;
  /** Fail a claimed task; schedule retry or mark terminal when attempts are exhausted. */
  failClaimedTask(input: {
    taskId: string;
    workerId: string;
    leaseGeneration: number;
    error: string;
    retryable?: boolean;
    retryDelaySeconds?: number;
  }): Promise<PersistedTask>;
  requestApproval(input: { missionId: string; taskId: string; userId: string; expiresAt?: string }): Promise<ApprovalRecord>;
  createApproval(input: {
    missionId: string;
    taskId: string;
    userId: string;
    requestedPayloadHash: string;
    expiresAt?: string;
  }): Promise<ApprovalRecord>;
  decideApproval(input: {
    approvalId: string;
    userId: string;
    decision: "approved" | "rejected";
    reason?: string;
    expectedStatus: "pending";
  }): Promise<ApprovalRecord>;
}
