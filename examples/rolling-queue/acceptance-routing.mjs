// These require a new baseline or an environment fix, not another code edit.
export function acceptanceBlocker(acceptance) {
  if (acceptance?.stale === true) return "acceptance_stale_base";
  if (acceptance?.status !== "failed") return null;
  for (const check of acceptance.checks ?? []) {
    const output = check.output_tail ?? "";
    if (check.exit_code === 3 && /\bheavy\.ps1\b/i.test(check.command) &&
        /^\[ERROR\] (?:heavy processes are still running|the processor is at|the machine is busy:).*Nothing started\.\s*$/im.test(output))
      return "acceptance_resource_busy";
    if (/Failed to resolve import ["'][^"']*\/data\/changelog\.json["'] from ["'][^"']*NewsPage\.tsx/i.test(output))
      return "acceptance_generated_changelog_missing";
  }
  return null;
}

// Only inspect simple cargo invocations, including heavy.ps1 -Command "... && cargo test ...".
// Cargo takes one TESTNAME; libtest accepts additional filters after the standalone --.
function multipleCargoFilters(command) {
  for (const part of command.split(/&&|\|\|/)) {
    const invocation = part.trim().replace(/^(?:pwsh|powershell)\b[^"']*?\s-Command\s+["']/i, "");
    if (!/^cargo(?:\.exe)?\s+test\s/.test(invocation)) continue;
    const args = invocation.split(/\s+--(?:\s|$)/, 1)[0];
    if (/\s--lib\s+[\w:]+\s+[\w:]+(?=\s|["']?$)/.test(args)) return true;
  }
  return false;
}

export function briefBlocker(brief, head, platform = process.platform) {
  const base = brief.workspace?.base_ref;
  if (head && brief.workspace?.kind === "git_worktree" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base) &&
      base.toLowerCase() !== head) return "refresh_brief_and_preflight";
  for (const check of [brief.acceptance?.commands].flat()) {
    const cmd = typeof check === "string" ? check : check?.command;
    if (typeof cmd !== "string") continue;
    if (multipleCargoFilters(cmd)) return "cargo_multiple_filters_before_separator";
    if (platform === "win32" && /\bnpm\.cmd\b.*\s(?:-t|--testNamePattern)(?:\s+|=)["'][^"']*\|/i.test(cmd))
      return "unsafe_cmd_test_filter";
  }
  return null;
}
