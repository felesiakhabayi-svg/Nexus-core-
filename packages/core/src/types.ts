export type TaskStatus =
  | "pending"
  | "running"
  | "retry_wait"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type MissionStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskExecutionContext {
  /** Aborted when the mission is cancelled or the task times out. */
  signal: AbortSignal;
  /** One-based execution attempt number. */
  attempt: number;
}

export interface RetryPolicy {
  /** Number of retries after the first attempt. */
  maxRetries: number;
  /** Initial delay before retrying a retryable failure. */
  baseDelayMs: number;
  /** Upper bound for exponential backoff. */
  maxDelayMs: number;
  /** Random jitter fraction from 0 to 1. */
  jitter: number;
}

export interface MissionTask {
  id: string;
  title: string;
  dependsOn?: string[];
  requiresApproval?: boolean;
  /** Only explicitly retryable errors are retried. */
  retry?: Partial<RetryPolicy>;
  /** A task should honor signal for prompt cooperative cancellation. */
  timeoutMs?: number;
  run: (context: TaskExecutionContext) => Promise<unknown>;
}

export interface Mission {
  id: string;
  goal: string;
  tasks: MissionTask[];
}

export interface TaskRecord {
  id: string;
  status: TaskStatus;
  attempts: number;
  output?: unknown;
  error?: string;
}

export interface MissionState {
  missionId: string;
  status: MissionStatus;
  tasks: TaskRecord[];
  approvalGranted: string[];
  cancelRequested: boolean;
}

export interface VerificationReport {
  missionId: string;
  passed: boolean;
  completedTasks: number;
  unfinishedTasks: string[];
  summary: string;
}
