import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, realpathSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../../src/infra/git.js";
import { findBinaryPath } from "../../src/infra/bin-resolver.js";
import { runSync } from "../../src/infra/process.js";
import { cargoTestSummary, refreshLocalRoots, refreshSharedCargo, incrementalHostTest } from "../../src/infra/cargo-freshness.js";
import { runAcceptance } from "../../src/app/acceptance.js";
import { requiresCargoRefresh } from "../../src/app/reviewed-landing.js";
import { withCargoSeat } from "../../src/infra/cargo-seat.js";

function fixture(t) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cargo-fresh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("only the opted-in host, target and debug library tests can use incremental CI compilation", async t => {
  const dir = fixture(t), policy = join(dir, "sample.json.cargo-cache");
  const target = "f:\\jobs", command = "cargo test --locked --offline --target-dir F:/jobs -p app --lib -- app::";
  const read = (overrides = {}, free = 8000) => incrementalHostTest({
    target, command, sessionId: "sample", env: { CI: "1" }, ...overrides
  }, dir, () => ({ bavail: free, bsize: 1024 * 1024 }));
  assert.equal(await read(), false);
  writeFileSync(policy, JSON.stringify({ target, reserveBytes: 5000 * 1024 * 1024 }));
  assert.equal(await read(), true);
  for (const overrides of [{ target: "f:\\x" }, { sessionId: "../sample" },
    { env: { CARGO_INCREMENTAL: "0" } }, { env: { CARGO_PROFILE_TEST_INCREMENTAL: "false" } },
    { command: command.replace("--lib", "--lib --release") },
    { command: command.replace("--lib", "--lib --profile custom") },
    { command: "git diff" }, { command: command.replace("--locked", "") }]) {
    assert.equal(await read(overrides), false);
  }
  assert.equal(await read({}, 4096), false);
  writeFileSync(policy, "{");
  assert.equal(await read(), false);
});

test("no checkout source contents, external files or hardlinks may be changed", async t => {
  const dir = fixture(t);
  const cwd = join(dir, "checkout");
  mkdirSync(cwd);
  const outside = join(dir, "other.rs");
  const inside = join(cwd, "lib.rs");
  const alias = join(cwd, "alias.rs");
  for (const f of [inside, outside]) { writeFileSync(f, "fn main() {}"); utimesSync(f, 60, 60); }
  linkSync(outside, alias);
  await assert.rejects(refreshLocalRoots(cwd, [inside, outside]), /outside_checkout/);
  await assert.rejects(refreshLocalRoots(cwd, [alias]), /not_private/);
  assert.equal(statSync(outside).mtimeMs, 60000);
  assert.equal(statSync(inside).mtimeMs, 60000);
  assert.equal(await refreshLocalRoots(cwd, [inside, inside]), 1);
  assert.ok(statSync(inside).mtimeMs > 60000);
  assert.equal(readFileSync(inside, "utf8"), "fn main() {}");
  await assert.rejects(refreshSharedCargo(cwd, { project_root: cwd, worktree_path: cwd }, "", process.env, false),
    /linked_checkout_required/);
});

test("libtest totals survive chunk boundaries, empty doctests and truncated diagnostics", () => {
  const summary = cargoTestSummary("cargo test --offline --lib");
  const report = n => "test result: ok. " + n + " passed; 0 failed; 0 ignored;\r\n";
  for (const char of report(0)) summary.add(char);
  assert.equal(summary.result().cargo_tests_passed, 0);
  for (const char of report(17)) summary.add(char);
  summary.add(report(13) + "a".repeat(80000) + "\n" + report(0));
  assert.equal(summary.result().cargo_tests_passed, 30);
  assert.equal(cargoTestSummary("cargo test --no-run"), undefined);
  assert.equal(cargoTestSummary("cargo test -- --list"), undefined);
  assert.equal(cargoTestSummary("cargo check"), undefined);
});

const cargo = findBinaryPath("cargo");
test("two linked worktrees predating the same target must execute their own Rust tests; stale receipts need rehearsal",
  { skip: !cargo || process.platform !== "win32", timeout: 60000 }, async t => {
    const dir = fixture(t);
    const root = join(dir, "main");
    const target = join(dir, "jobs");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "Cargo.toml"), '[package]\nname="fresh_check"\nversion="0.1.0"\nedition="2021"\n');
    writeFileSync(join(root, "src/lib.rs"), "mod tests;");
    writeFileSync(join(root, "src/tests.rs"), "#[test] fn original() {}");
    runSync(cargo, ["generate-lockfile", "--offline"], { cwd: root, windowsHide: true });
    runGit(root, ["init"]);
    runGit(root, ["add", "."]);
    runGit(root, ["-c", "user.name=unit", "-c", "user.email=test@example.org", "commit", "-m", "baseline"]);
    const command = "cargo test --offline --locked --target-dir " + target.replaceAll("\\", "/") + " --lib";
    const worker = { session_id: "local", workspace_kind: "git_worktree", sandbox: "workspace-write",
      project_root: root, guard_policy: { writableRoots: [target] }, acceptance: [command] };
    assert.equal(requiresCargoRefresh(worker), true);
    assert.equal(requiresCargoRefresh(worker, "linux"), false);
    const main = statSync(join(root, "src/lib.rs")).mtimeMs;
    const trees = ["one", "two", ".verify-t/checkout"];
    for (const [i, name] of trees.entries()) {
      const cwd = join(dir, name);
      runGit(root, ["worktree", "add", "--detach", cwd, "HEAD"]);
      writeFileSync(join(cwd, "src/tests.rs"), "#[test] fn marker_" + i + "() {}");
      for (const path of ["Cargo.toml", "src/lib.rs", "src/tests.rs"]) utimesSync(join(cwd, path), 90, 90);
    }
    for (const i of [0, 1, 2, 0]) {
      const cwd = join(dir, trees[i]);
      const integration = i === 2;
      const sharedWorker = { ...worker, worktree_path: integration ? join(dir, "two") : cwd };
      const result = await runAcceptance([command], { cwd, sharedWorker, integration, taskId: "fixture", run: i + 1 });
      assert.ok(result.passed, JSON.stringify(result));
      assert.equal(result.checks[0].command, command);
      assert.equal(result.checks[0].cargo_tests_passed, 1);
      assert.ok(result.checks[0].cargo_local_roots > 0);
      assert.match(result.checks[0].output_tail, new RegExp("marker_" + i + " .*ok"));
      assert.equal(statSync(join(cwd, "src/tests.rs")).mtimeMs, 90000);
      assert.equal(runGit(cwd, ["diff", "--name-only"]), "src/tests.rs");
    }
    // Different predated module bodies, same Cargo outputs, same logical
    // path. Switching A/B/rehearsal/A must never return a sibling's binary.
    let stableName;
    for (const i of [0, 1, 2, 0]) {
      const cwd = join(dir, trees[i]), integration = i === 2;
      const owner = { ...worker, worktree_path: integration ? join(dir, "one") : cwd };
      await refreshSharedCargo(cwd, owner, command, process.env, integration);
      const args = { cwd, worker: owner, target, integration };
      await withCargoSeat(args, async (path, stable) => {
        assert.ok(stable);
        stableName ??= path;
        assert.equal(path, stableName);
        assert.equal(realpathSync.native(path), realpathSync.native(cwd));
        await withCargoSeat(args, (busy, ok) => { assert.equal(ok, false); assert.equal(busy, cwd); });
        const r = runSync(cargo, ["test", "--offline", "--locked", "--target-dir", target, "--lib"],
          { cwd: path, env: { ...process.env, CARGO_INCREMENTAL: "1" }, windowsHide: true, encoding: "utf8" });
        assert.match(r, new RegExp("marker_" + i + " .*ok"));
      });
      assert.ok(!existsSync(stableName));
    }
    const one = join(dir, "one");
    await assert.rejects(withCargoSeat({cwd: one, worker: {...worker, worktree_path: one}, target},
      () => { throw Error("cancelled"); }), /cancelled/);
    assert.ok(!existsSync(stableName) && existsSync(one));
    const empty = await runAcceptance([command + " -- missing_test_name"], {
      cwd: one, sharedWorker: { ...worker, worktree_path: one }, taskId: "fixture", run: 4
    });
    assert.equal(empty.passed, false);
    assert.equal(empty.checks[0].exit_code, 0);
    assert.equal(empty.checks[0].empty_test_run, true);
    assert.equal(statSync(join(root, "src/lib.rs")).mtimeMs, main);
  });
