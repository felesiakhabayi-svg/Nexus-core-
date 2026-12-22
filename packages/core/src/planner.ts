import type { Mission } from "./types.js";

export function createExecutionPlan(mission: Mission): string[] {
  const byId = new Map(mission.tasks.map((task) => [task.id, task]));
  if (byId.size !== mission.tasks.length) throw new Error("Task IDs must be unique.");
  for (const task of mission.tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!byId.has(dependency)) throw new Error(`Unknown dependency '${dependency}' in task '${task.id}'.`);
      if (dependency === task.id) throw new Error(`Task '${task.id}' cannot depend on itself.`);
    }
  }
  const ordered: string[] = [];
  const temporary = new Set<string>();
  const permanent = new Set<string>();
  function visit(id: string): void {
    if (permanent.has(id)) return;
    if (temporary.has(id)) throw new Error("Mission contains a dependency cycle.");
    temporary.add(id);
    const task = byId.get(id)!;
    for (const dependency of task.dependsOn ?? []) visit(dependency);
    temporary.delete(id);
    permanent.add(id);
    ordered.push(id);
  }
  for (const task of mission.tasks) visit(task.id);
  return ordered;
}
