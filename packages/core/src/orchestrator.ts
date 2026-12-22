import { createExecutionPlan } from "./planner.js";
import type { Mission, MissionState, VerificationReport } from "./types.js";

export class NexusOrchestrator {
  private readonly states = new Map<string, MissionState>();
  private readonly cancelled = new Set<string>();

  getState(missionId: string): MissionState | undefined {
    const state = this.states.get(missionId);
    return state ? structuredClone(state) : undefined;
  }

  cancel(missionId: string): void {
    this.cancelled.add(missionId);
    const state = this.states.get(missionId);
    if (state && state.status !== "completed" && state.status !== "failed") state.status = "cancelled";
  }

  approve(missionId: string, taskId: string): void {
    const state = this.states.get(missionId);
    if (!state) throw new Error("Mission state was not found.");
    if (!state.approvalGranted.includes(taskId)) state.approvalGranted.push(taskId);
    if (state.status === "waiting_approval") state.status = "pending";
  }

  async run(mission: Mission): Promise<MissionState> {
    const plan = createExecutionPlan(mission);
    const previous = this.states.get(mission.id);
    const state: MissionState = previous ?? {
      missionId: mission.id,
      status: "pending",
      tasks: mission.tasks.map(({ id }) => ({ id, status: "pending" })),
      approvalGranted: []
    };
    this.states.set(mission.id, state);
    state.status = "running";
    const byId = new Map(mission.tasks.map((task) => [task.id, task]));

    for (const id of plan) {
      if (this.cancelled.has(mission.id)) { state.status = "cancelled"; break; }
      const task = byId.get(id)!;
      const record = state.tasks.find((item) => item.id === id)!;
      if (record.status === "completed") continue;
      const dependenciesComplete = (task.dependsOn ?? []).every((dependency) =>
        state.tasks.find((item) => item.id === dependency)?.status === "completed"
      );
      if (!dependenciesComplete) { state.status = "failed"; record.status = "failed"; record.error = "A dependency did not complete."; break; }
      if (task.requiresApproval && !state.approvalGranted.includes(id)) {
        record.status = "waiting_approval";
        state.status = "waiting_approval";
        break;
      }
      record.status = "running";
      try {
        record.output = await task.run();
        record.status = "completed";
        delete record.error;
      } catch (error) {
        record.status = "failed";
        record.error = error instanceof Error ? error.message : String(error);
        state.status = "failed";
        break;
      }
    }
    if (state.status === "running" && state.tasks.every((task) => task.status === "completed")) state.status = "completed";
    return structuredClone(state);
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
      summary: passed ? "All mission tasks completed." : "Mission is not fully complete; inspect unfinished tasks."
    };
  }
}
