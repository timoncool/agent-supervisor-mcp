import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAcceptanceBlock, buildGoalPreamble, buildGuardPreamble } from "../../src/domain/prompt.js";

test("a worker may not invent a goal token budget", () => {
  const withoutBudget = buildGoalPreamble({ objective: "finish the gate" });
  assert.match(withoutBudget, /Omit token_budget, or pass null/);
  assert.match(withoutBudget, /any number, including 0 or 1, is denied/);
  assert.doesNotMatch(withoutBudget, /token_budget \d+/);
});

test("an explicit goal token budget is passed through exactly", () => {
  const budgeted = buildGoalPreamble({ objective: "finish the gate", tokenBudget: 24000 });
  assert.match(budgeted, /token_budget 24000/);
  assert.match(budgeted, /Include that token_budget exactly/);
});

test("the worker is told to use the supervisor acceptance CLI instead of its interactive shell", () => {
  const text = buildAcceptanceBlock(["npm test"], { platform: "linux" });
  assert.match(text, /AGENT_SUPERVISOR_ACCEPTANCE_CLI/);
  assert.match(text, /Do not retype the commands in zsh/);
  assert.match(text, /non-interactive Bash with errexit and pipefail/);
});

test("Windows self-checks use the PowerShell environment on launch and resume", () => {
  for (const resume of [false, true]) {
    const text = buildAcceptanceBlock(["npm test"], { platform: "win32", resume });
    assert.ok(text.includes('node "$env:AGENT_SUPERVISOR_ACCEPTANCE_CLI"'));
    assert.match(text, /empty output is not success/);
    assert.doesNotMatch(text, /zsh|bash -lc/);
  }
});

test("only Windows studio FIFO checks defer the full contract to the host", () => {
  for (const resume of [false, true]) {
    for (const path of ["C:/example/studio-iteration-scripts/heavy.ps1",
      '"D:\\my tools\\studio-iteration-scripts\\heavy.ps1"']) {
      const cmd = "pwsh -NoProfile -File " + path + " -Command check";
      for (const check of [cmd, { command: cmd }]) {
        const text = buildAcceptanceBlock(["node --test", check], { platform: "win32", resume });
        assert.match(text, /pending, not passed/);
        assert.match(text, /node --test/);
        assert.match(text, /heavy\.ps1/);
        assert.doesNotMatch(text, /AGENT_SUPERVISOR_ACCEPTANCE_CLI|Run that contract/);
      }
    }
    assert.match(buildAcceptanceBlock(["pwsh -File D:/local/heavy.ps1"], { platform: "win32", resume }), /PowerShell/);
  }
});

test("overlapping worktrees defer duplicate Cargo gates but retain all host commands on launch and resume", () => {
  const sharedWorker = { session_id: "s", workspace_kind: "git_worktree", sandbox: "workspace-write",
    guard_policy: { writableRoots: ["F:\\build\\shared"] } };
  const command = "cargo test --locked --offline --target-dir F:/build/shared -p server --lib -- audio::";
  for (const resume of [false, true]) {
    const opts = { platform: "win32", sharedWorker, resume };
    for (const entry of [command, {command}]) {
      const text = buildAcceptanceBlock(["git diff --check", entry], opts);
      assert.match(text, /pending, not passed/);
      assert.ok(text.includes(command) && text.includes("git diff --check"));
      assert.doesNotMatch(text, /AGENT_SUPERVISOR_ACCEPTANCE_CLI|Run that contract/);
    }
    for (const worker of [null, {...sharedWorker, session_id: null}, {...sharedWorker, workspace_kind:"scratch"},
      {...sharedWorker, sandbox:"read-only"}, {...sharedWorker, guard_policy:{writableRoots:["F:\\build"]}}]) {
      assert.match(buildAcceptanceBlock([command], {...opts, sharedWorker:worker}), /AGENT_SUPERVISOR_ACCEPTANCE_CLI/);
    }
    for (const other of ["cargo test", "echo "+command, command.replace("shared","shared2"),
      command.replace("F:/build/shared","target"), command.replace("test","tree")]) {
      assert.match(buildAcceptanceBlock([other], opts), /AGENT_SUPERVISOR_ACCEPTANCE_CLI/);
    }
    assert.match(buildAcceptanceBlock([command], {...opts, platform:"linux"}), /AGENT_SUPERVISOR_ACCEPTANCE_CLI/);
  }
});

test("Git write workers leave commits and post-landing cleanliness to the dispatcher", () => {
  const text = buildGuardPreamble({ sandbox: "workspace-write", workspaceKind: "git_worktree", ownedPaths: ["src"] });
  assert.match(text, /Do not run git add, git commit or git commit --amend/);
  assert.match(text, /land_worker.*commit_message/);
  assert.match(text, /clean.*after landing/i);
  assert.match(text, /report.*conflict/i);
  assert.doesNotMatch(buildGuardPreamble({ sandbox: "read-only", ownedPaths: [] }), /land_worker/);
});
