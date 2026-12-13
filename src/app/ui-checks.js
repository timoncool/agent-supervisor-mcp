// Opt in only for the known Studio contract. Two Vitest processes must
// not share a results cache; keep the targeted and full suites in order.
export function uiGroups(commands) {
  if (!Array.isArray(commands) || commands.length !== 5 || commands.some(c => typeof c !== "string")) return null;
  const [diff, unit, lint, build, suite] = commands;
  const runner = suite.match(/^((?:[A-Za-z]:[\w./-]+\/node\.exe [A-Za-z]:[\w./-]+\/pnpm\.cjs|pnpm)) test$/)?.[1];
  if (!runner || diff !== "git diff --check" || lint !== runner + " check" || build !== runner + " build") return null;
  if (!unit.startsWith(runner + " ") || !/^exec vitest run tests\/pixoo\/[A-H]\d{2}\.test\.ts$/.test(unit.slice(runner.length + 1))) return null;
  return [[0], [1, 4], [2], [3]];
}

export async function runUiGroups(commands, groups, options, run) {
  const started_at = new Date().toISOString();
  const control = options.control ?? {};
  const children = new Set();
  const results = Array(commands.length);
  let cancelled = false;
  control.kill = () => {
    cancelled = true;
    for (const child of children) child.kill?.();
  };
  const execute = async indexes => {
    const child = { isCancelled: () => cancelled || control.isCancelled?.() };
    children.add(child);
    try {
      for (const i of indexes) {
        if (child.isCancelled()) break;
        results[i] = await run([commands[i]], { ...options, control: child, uiParallel: false });
        if (results[i].status === "cancelled") cancelled = true;
      }
    } finally { children.delete(child); }
  };
  try {
    await execute(groups[0]);
    if (results[0]?.passed) {
      const settled = await Promise.allSettled(groups.slice(1).map(execute));
      const error = settled.find(x => x.status === "rejected");
      if (error) throw error.reason;
    }
  } finally { control.kill = null; }
  const checks = results.flatMap(r => r?.checks ?? []);
  const passed = checks.length === commands.length && results.every(r => r?.passed === true);
  cancelled ||= Boolean(control.isCancelled?.());
  return { run: options.run ?? null, status: cancelled ? "cancelled" : passed ? "passed" : "failed",
    passed: cancelled ? null : passed, started_at, finished_at: new Date().toISOString(), checks };
}
