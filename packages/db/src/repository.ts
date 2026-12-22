import type {
  ApprovalRecord,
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
