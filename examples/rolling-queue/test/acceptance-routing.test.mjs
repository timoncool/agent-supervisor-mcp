import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {acceptanceBlocker, briefBlocker} from "../acceptance-routing.mjs";

test("cargo test accepts multiple lib filters only on the test binary side",()=>{
  const check = command => briefBlocker({acceptance:{commands:[command]}},null,"linux");
  const cargo = "cargo test --locked --offline -j 1 --target-dir D:/repo/target -p server --lib";
  const bad = cargo + " mcp::tests::create_form_ mcp::tests::every_tool_is_in_the_skill -- --test-threads=1";
  assert.equal(check(bad),"cargo_multiple_filters_before_separator");
  assert.equal(check({command:'pwsh -File heavy.ps1 -Command "cmake -E touch_nocreate lib.rs && '+bad+'"'}),
    "cargo_multiple_filters_before_separator");
  assert.equal(check(cargo+" -- mcp::tests::a mcp::tests::b --test-threads=1"),null);
  assert.equal(check(cargo+" mcp::tests::a -- mcp::tests::b --test-threads=1"),null);
  assert.equal(check(cargo+" single --features some_feature"),null);
  assert.equal(check(cargo+' "a b" -- --exact'),null);
  assert.equal(check("cargo test -- --lib a b"),null);
  assert.equal(check("echo "+bad),null);
});

test("infrastructure failures and stale results never ask a coder to change source",()=>{
  const failed=(command,exit_code,output_tail)=>({status:"failed",checks:[{command,exit_code,output_tail}]});
  assert.equal(acceptanceBlocker({status:"passed",stale:true}),"acceptance_stale_base");
  assert.equal(acceptanceBlocker(failed("pwsh -File D:/tools/heavy.ps1 -Owner test",3,
    "[ERROR] heavy processes are still running after 0 s: cargo pid=9. Nothing started.")),"acceptance_resource_busy");
  assert.equal(acceptanceBlocker(failed("pwsh -File heavy.ps1",3,"[ERROR] the machine is busy: art runs cargo. Nothing started.")),"acceptance_resource_busy");
  assert.equal(acceptanceBlocker(failed("npm.cmd test",1,'Failed to resolve import "../data/changelog.json" from "components/NewsPage.tsx"')),"acceptance_generated_changelog_missing");
  assert.equal(acceptanceBlocker(failed("npm.cmd test",1,"AssertionError: received undefined")),null);
  assert.equal(acceptanceBlocker(failed("pwsh -File heavy.ps1",3,"[OK] held\nAssertion failed")),null);
  assert.equal(acceptanceBlocker(failed("node test",3,"Nothing started.")),null);
});

test("reject stale pinned work and Windows cmd pipe filters before dispatch",()=>{
  const brief={cwd:".",workspace:{kind:"git_worktree",base_ref:"a".repeat(40)},
    acceptance:{commands:['npm.cmd --prefix app test -- Form.test.tsx -t "Flash|recipe|auto_duration"']}};
  assert.equal(briefBlocker(brief,"a".repeat(40),"win32"),"unsafe_cmd_test_filter");
  assert.equal(briefBlocker(brief,"a".repeat(40),"linux"),null);
  brief.acceptance.commands=["npm.cmd --prefix app test -- Form.test.tsx"];
  assert.equal(briefBlocker(brief,"a".repeat(40),"win32"),null);
  assert.equal(briefBlocker(brief,"b".repeat(40),"win32"),"refresh_brief_and_preflight");
});
