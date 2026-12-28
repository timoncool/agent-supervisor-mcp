// Scheduling hints only. This graph cannot satisfy a dependency or a gate.
// Count each blocked task once for the unique unfinished frontier it needs.
// A diamond through one root counts once; unrelated roots, missing links,
// cycles and explicit manual steps never inflate one another's priority.
export function unlockPressure(tasks) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const pressure = new Map();
  if (byId.size !== tasks.length) return pressure;
  const outgoing = new Map(), waiting = new Map(), origin = new Map(), ready = [];
  for (const task of tasks) {
    const open = !task.manual_check && (task.status === "pending" || task.status === "deferred");
    const parents = open && Array.isArray(task.depends_on) ? task.depends_on : [];
    let n = 0;
    for (const parent of parents) {
      if (byId.get(parent)?.status === "landed") continue;
      if (!outgoing.has(parent)) outgoing.set(parent, []);
      outgoing.get(parent).push(task.id);
      n++;
    }
    if (n) waiting.set(task.id, n);
    else {
      origin.set(task.id, task.id);
      ready.push(task.id);
    }
  }
  for (const id of ready) {
    const root = origin.get(id);
    for (const child of outgoing.get(id) ?? []) {
      if (!origin.has(child)) origin.set(child, root);
      else if (origin.get(child) !== root) origin.set(child, null);
      const count = waiting.get(child) - 1;
      waiting.set(child, count);
      if (!count) {
        const source = origin.get(child);
        if (source != null) pressure.set(source, (pressure.get(source) ?? 0) + 1);
        ready.push(child);
      }
    }
  }
  return pressure;
}
