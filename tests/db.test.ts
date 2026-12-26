import { describe, expect, it } from "vitest";
import { assertJsonValue, validateMissionInput, type CreateMissionInput } from "../packages/db/src/index.js";

const validMission: CreateMissionInput = {
  userId: "user-1",
  goal: "Prepare a research summary",
  tasks: [
    {
      key: "research",
      title: "Research",
      taskType: "research.web",
      payload: { query: "durable queues", limit: 5 },
      dependsOn: [],
      requiresApproval: false,
      maxAttempts: 3
    },
    {
      key: "summarize",
      title: "Summarize",
      taskType: "document.summarize",
      payload: { style: "concise" },
      dependsOn: ["research"],
      requiresApproval: false,
      maxAttempts: 2
    }
  ]
};

describe("NEXUS database contracts", () => {
  it("accepts a serializable mission definition", () => {
    expect(() => validateMissionInput(validMission)).not.toThrow();
  });

  it("rejects missions with no tasks because they cannot reach a terminal state", () => {
    const invalid = structuredClone(validMission);
    invalid.tasks = [];
    expect(() => validateMissionInput(invalid)).toThrow("between 1 and 100 tasks");
  });

  it("rejects oversized mission goals", () => {
    const invalid = structuredClone(validMission);
    invalid.goal = "x".repeat(8001);
    expect(() => validateMissionInput(invalid)).toThrow("8000 characters");
  });

  it("rejects unknown task dependencies", () => {
    const invalid = structuredClone(validMission);
    invalid.tasks[1]!.dependsOn = ["missing"];
    expect(() => validateMissionInput(invalid)).toThrow("unknown dependency");
  });


  it("rejects dependency cycles that would leave tasks permanently blocked", () => {
    const invalid = structuredClone(validMission);
    invalid.tasks[0]!.dependsOn = ["summarize"];
    expect(() => validateMissionInput(invalid)).toThrow("cycle");
  });

  it("rejects duplicate task keys", () => {
    const invalid = structuredClone(validMission);
    invalid.tasks[1]!.key = "research";
    expect(() => validateMissionInput(invalid)).toThrow("unique");
  });

  it("rejects non-finite numbers", () => {
    expect(() => assertJsonValue({ amount: Number.POSITIVE_INFINITY })).toThrow("Non-finite");
  });

  it("rejects circular values", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => assertJsonValue(circular)).toThrow("Circular");
  });

  it("rejects runtime-only objects such as Date", () => {
    expect(() => assertJsonValue({ createdAt: new Date() })).toThrow("plain objects");
  });
});
