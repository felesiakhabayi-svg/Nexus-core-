import { describe, expect, it } from "vitest";
import { createExecutionPlan, NexusOrchestrator } from "../packages/core/src/index.js";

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
});
