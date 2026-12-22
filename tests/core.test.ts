import { describe, expect, it } from "vitest";
import {
  createExecutionPlan,
  NexusOrchestrator,
  NonRetryableTaskError,
  RetryableTaskError
} from "../packages/core/src/index.js";

describe("NEXUS CORE foundation", () => {
  it("orders tasks after their dependencies", () => {
    const plan = createExecutionPlan({ id: "m1", goal: "test", tasks: [
      { id: "b", title: "Second", dependsOn: ["a"], run: async () => "b" },
      { id: "a", title: "First", run: async () => "a" }
    ] });
    expect(plan).toEqual(["a", "b"]);
  });

  it("stops at an approval gate and resumes after approval", async () => {
    const core = new NexusOrchestrator();
    const mission = { id: "m2", goal: "approval test", tasks: [
      { id: "safe", title: "Safe task", run: async () => "done" },
      { id: "sensitive", title: "Sensitive task", dependsOn: ["safe"], requiresApproval: true, run: async () => "approved" }
    ] };
    const waiting = await core.run(mission);
    expect(waiting.status).toBe("waiting_approval");
    core.approve("m2", "sensitive");
    const complete = await core.run(mission);
    expect(complete.status).toBe("completed");
    expect(core.verify("m2").passed).toBe(true);
  });

  it("retries only explicitly retryable failures and records attempts", async () => {
    const core = new NexusOrchestrator({ sleep: async () => undefined, random: () => 0.5 });
    let calls = 0;
    const state = await core.run({ id: "retry", goal: "retry test", tasks: [{
      id: "flaky",
      title: "Flaky task",
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0, jitter: 0 },
      run: async () => {
        calls += 1;
        if (calls < 3) throw new RetryableTaskError("temporary failure");
        return "recovered";
      }
    }] });
    expect(state.status).toBe("completed");
    expect(state.tasks[0]?.attempts).toBe(3);
    expect(state.tasks[0]?.output).toBe("recovered");
  });

  it("does not retry permanent failures", async () => {
    const core = new NexusOrchestrator({ sleep: async () => undefined });
    let calls = 0;
    const state = await core.run({ id: "permanent", goal: "no retry", tasks: [{
      id: "invalid",
      title: "Invalid task",
      run: async () => {
        calls += 1;
        throw new NonRetryableTaskError("invalid input");
      }
    }] });
    expect(state.status).toBe("failed");
    expect(calls).toBe(1);
    expect(state.tasks[0]?.attempts).toBe(1);
  });

  it("aborts an active task when its mission is cancelled", async () => {
    const core = new NexusOrchestrator();
    let started = false;
    const mission = { id: "cancel", goal: "cancel active work", tasks: [{
      id: "long",
      title: "Long task",
      run: ({ signal }: { signal: AbortSignal }) => new Promise<string>((_resolve, reject) => {
        started = true;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })
    }] };
    const running = core.run(mission);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(true);
    core.cancel("cancel");
    const state = await running;
    expect(state.status).toBe("cancelled");
    expect(state.tasks[0]?.status).toBe("cancelled");
  });

  it("rejects overlapping runs for the same mission", async () => {
    const core = new NexusOrchestrator();
    let release!: () => void;
    const mission = { id: "overlap", goal: "one run only", tasks: [{
      id: "wait",
      title: "Wait",
      run: () => new Promise<void>((resolve) => { release = resolve; })
    }] };
    const first = core.run(mission);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(core.run(mission)).rejects.toThrow("already running");
    release();
    await first;
  });


  it("turns a task timeout into a retryable failure", async () => {
    const core = new NexusOrchestrator();
    const state = await core.run({ id: "timeout", goal: "timeout test", tasks: [{
      id: "stuck",
      title: "Stuck task",
      timeoutMs: 5,
      retry: { maxRetries: 0 },
      run: () => new Promise<string>(() => undefined)
    }] });
    expect(state.status).toBe("failed");
    expect(state.tasks[0]?.attempts).toBe(1);
    expect(state.tasks[0]?.error).toContain("timeout of 5ms");
  });

  it("does not allow a cancelled mission to restart", async () => {
    const core = new NexusOrchestrator();
    const mission = { id: "cancelled", goal: "cancel before start", tasks: [
      { id: "task", title: "Task", run: async () => "done" }
    ] };
    core.cancel("cancelled");
    // A cancellation before a mission has state is a no-op; once started, it is durable in this process.
    const running = core.run(mission);
    core.cancel("cancelled");
    await running;
    await expect(core.run(mission)).rejects.toThrow("cancelled mission");
  });
});
