import { createExecutionPlan } from "./planner.js";
import { errorMessage, isRetryableError, TaskCancelledError, TaskTimeoutError } from "./errors.js";
import { calculateRetryDelay, resolveRetryPolicy } from "./retry.js";
import type { Mission, MissionState, TaskRecord, VerificationReport } from "./types.js";

export interface OrchestratorOptions {
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new TaskCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new TaskCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function makeTaskRecord(id: string): TaskRecord {
  return { id, status: "pending", attempts: 0 };
}

export class NexusOrchestrator {
  private readonly states = new Map<string, MissionState>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly activeMissions = new Set<string>();
  private readonly options: Required<OrchestratorOptions>;

  constructor(options: OrchestratorOptions = {}) {
    this.options = { sleep: options.sleep ?? defaultSleep, random: options.random ?? Math.random };
  }

  getState(missionId: string): MissionState | undefined {
    const state = this.states.get(missionId);
    return state ? structuredClone(state) : undefined;
  }

  cancel(missionId: string): void {
    const state = this.states.get(missionId);
    if (!state || ["completed", "failed", "cancelled"].includes(state.status)) return;
    state.cancelRequested = true;
    state.status = "cancelled";
    for (const task of state.tasks) {
      if (["pending", "retry_wait", "waiting_approval"].includes(task.status)) task.status = "cancelled";
    }
    this.controllers.get(missionId)?.abort();
  }

  approve(missionId: string, taskId: string): void {
    const state = this.states.get(missionId);
    if (!state) throw new Error("Mission state was not found.");
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`Task '${taskId}' was not found in mission '${missionId}'.`);
    if (task.status !== "waiting_approval" && !state.approvalGranted.includes(taskId)) {
      throw new Error(`Task '${taskId}' is not waiting for approval.`);
    }
    if (!state.approvalGranted.includes(taskId)) state.approvalGranted.push(taskId);
    if (state.status === "waiting_approval") state.status = "pending";
  }

  async run(mission: Mission): Promise<MissionState> {
    if (this.activeMissions.has(mission.id)) throw new Error(`Mission '${mission.id}' is already running.`);
    const plan = createExecutionPlan(mission);
    const previous = this.states.get(mission.id);
    if (previous?.status === "cancelled" || previous?.cancelRequested) throw new Error("A cancelled mission cannot be resumed.");

    const state: MissionState = previous ?? {
      missionId: mission.id,
      status: "pending",
      tasks: mission.tasks.map(({ id }) => makeTaskRecord(id)),
      approvalGranted: [],
      cancelRequested: false
    };

    const existingIds = state.tasks.map((task) => task.id).sort();
    const incomingIds = mission.tasks.map((task) => task.id).sort();
    if (existingIds.length !== incomingIds.length || existingIds.some((id, index) => id !== incomingIds[index])) {
      throw new Error("Mission task IDs changed; create a new mission ID for a changed plan.");
    }

    this.states.set(mission.id, state);
    this.activeMissions.add(mission.id);
    const controller = new AbortController();
    this.controllers.set(mission.id, controller);
    state.status = "running";
    const byId = new Map(mission.tasks.map((task) => [task.id, task]));

    try {
      for (const id of plan) {
        if (controller.signal.aborted || state.cancelRequested) {
          state.status = "cancelled";
          break;
        }
        const definition = byId.get(id)!;
        const record = state.tasks.find((item) => item.id === id)!;
        if (record.status === "completed") continue;
        if (record.status === "cancelled") {
          state.status = "cancelled";
          break;
        }

        const dependenciesComplete = (definition.dependsOn ?? []).every((dependency) =>
          state.tasks.find((item) => item.id === dependency)?.status === "completed"
        );
        if (!dependenciesComplete) {
          record.status = "failed";
          record.error = "A dependency did not complete.";
          state.status = "failed";
          break;
        }
        if (definition.requiresApproval && !state.approvalGranted.includes(id)) {
          record.status = "waiting_approval";
          state.status = "waiting_approval";
          break;
        }

        const policy = resolveRetryPolicy(definition.retry);
        let completed = false;
        while (!completed) {
          if (controller.signal.aborted) {
            record.status = "cancelled";
            state.status = "cancelled";
            break;
          }
          record.status = "running";
          record.attempts += 1;
          try {
            record.output = await this.executeWithTimeout(definition, controller, record.attempts);
            record.status = "completed";
            delete record.error;
            completed = true;
          } catch (error) {
            if (controller.signal.aborted || error instanceof TaskCancelledError) {
              record.status = "cancelled";
              state.status = "cancelled";
              break;
            }
            record.error = errorMessage(error);
            const retriesUsed = record.attempts - 1;
            if (!isRetryableError(error) || retriesUsed >= policy.maxRetries) {
              record.status = "failed";
              state.status = "failed";
              break;
            }
            record.status = "retry_wait";
            const delay = calculateRetryDelay(retriesUsed + 1, policy, this.options.random);
            try {
              await this.options.sleep(delay, controller.signal);
            } catch {
              record.status = "cancelled";
              state.status = "cancelled";
              break;
            }
          }
        }
        if (state.status === "failed" || state.status === "cancelled") break;
      }

      if (state.status === "running" && state.tasks.every((task) => task.status === "completed")) state.status = "completed";
      return structuredClone(state);
    } finally {
      this.activeMissions.delete(mission.id);
      this.controllers.delete(mission.id);
    }
  }

  private async executeWithTimeout(
    task: Mission["tasks"][number],
    missionController: AbortController,
    attempt: number
  ): Promise<unknown> {
    const taskController = new AbortController();
    const abortFromMission = () => taskController.abort();
    missionController.signal.addEventListener("abort", abortFromMission, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectOnAbort: (() => void) | undefined;
    try {
      if (task.timeoutMs !== undefined && (!Number.isFinite(task.timeoutMs) || task.timeoutMs <= 0)) {
        throw new Error("timeoutMs must be a positive number.");
      }
      const execution = task.run({ signal: taskController.signal, attempt });
      const aborted = new Promise<never>((_, reject) => {
        rejectOnAbort = () => reject(new TaskCancelledError());
        if (taskController.signal.aborted) rejectOnAbort();
        else taskController.signal.addEventListener("abort", rejectOnAbort, { once: true });
      });
      if (task.timeoutMs === undefined) return await Promise.race([execution, aborted]);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new TaskTimeoutError(task.timeoutMs!));
          taskController.abort();
        }, task.timeoutMs);
      });
      return await Promise.race([execution, timeout, aborted]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (rejectOnAbort) taskController.signal.removeEventListener("abort", rejectOnAbort);
      missionController.signal.removeEventListener("abort", abortFromMission);
    }
  }

  verify(missionId: string): VerificationReport {
    const state = this.states.get(missionId);
    if (!state) throw new Error("Mission state was not found.");
    const unfinishedTasks = state.tasks.filter((task) => task.status !== "completed").map((task) => task.id);
    const passed = state.status === "completed" && unfinishedTasks.length === 0;
    return {
      missionId,
      passed,
      completedTasks: state.tasks.length - unfinishedTasks.length,
      unfinishedTasks,
      summary: passed
        ? "All mission tasks completed; this is a state check, not independent validation of task outputs."
        : "Mission is not fully complete; inspect unfinished tasks."
    };
  }
}
