export type TaskStatus = "pending" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled";

export interface MissionTask {
  id: string;
  title: string;
  dependsOn?: string[];
  requiresApproval?: boolean;
  run: () => Promise<unknown>;
}

export interface Mission {
  id: string;
  goal: string;
  tasks: MissionTask[];
}

export interface TaskRecord {
  id: string;
  status: TaskStatus;
  output?: unknown;
  error?: string;
}

export interface MissionState {
  missionId: string;
  status: "pending" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
  tasks: TaskRecord[];
  approvalGranted: string[];
}

export interface VerificationReport {
  missionId: string;
  passed: boolean;
  completedTasks: number;
  unfinishedTasks: string[];
  summary: string;
}
