import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { git, makeRepo, tempHome } from "./helpers.js";
import { rebaseWorktree } from "../../src/app/rebase.js";

async function example(count) {
  const home = await tempHome("supervisor-parallel-rebase-");
  const { dir } = await makeRepo(join(home, "repo"));
  const base = git(dir, ["rev-parse", "HEAD"]);
  await writeFile(join(dir, "first.txt"), "user draft\n");
  git(dir, ["stash", "push", "-q", "-m", "unrelated"]);
  const prior = git(dir, ["stash", "list", "--format=%H"]);
  const tasks = [];
  for (let i = 0; i < count; ++i) {
    const cwd = join(home, "worker-" + i);
    git(dir, ["worktree", "add", "-q", "-b", "task-" + i, cwd, base]);
    await writeFile(join(cwd, "second.txt"), "edit " + i + "\n");
    await writeFile(join(cwd, "draft " + i + ".bin"), Buffer.from([0, i, 255]));
    tasks.push({ id:"test-" + i, base_commit:base, worktree_path:cwd });
  }
  await writeFile(join(dir, "later.txt"), "now\n");
  git(dir, ["add", "later.txt"]);
  git(dir, ["commit", "-qm", "advance"]);
  return { tasks, dir, prior, head:git(dir, ["rev-parse", "HEAD"]) };
}

test("moving a draft does not touch the shared stash even transiently", async () => {
  const {tasks:[task], dir, head, prior} = await example(1);
  const hooks = join(dir, ".git", "private-hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "reference-transaction"),
    '#!/bin/sh\nif test "$1" = prepared && grep -q " refs/stash$"; then exit 1; fi\nexit 0\n', {mode:0o755});
  git(dir, ["config", "core.hooksPath", hooks.replaceAll("\\", "/")]);
  const moved = rebaseWorktree(task, head);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(git(dir, ["stash", "list", "--format=%H"]), prior);
});

test("concurrent linked worktrees keep their own tracked and untracked drafts", async () => {
  const {tasks, dir, head, prior} = await example(5);
  const moduleUrl = new URL("../../src/app/rebase.js", import.meta.url).href;
  const results = await Promise.all(tasks.map(task => new Promise((resolve, reject) => {
    const child = new Worker(`
      const {parentPort,workerData:data}=require("node:worker_threads");
      import(data.moduleUrl).then(m=>parentPort.postMessage(m.rebaseWorktree(data.task,data.head)));
    `, {eval:true, workerData:{moduleUrl,task,head}});
    child.once("message", resolve);
    child.once("error", reject);
  })));
  for (const [i,task] of tasks.entries()) {
    const cwd = task.worktree_path;
    assert.equal(results[i].ok, true, JSON.stringify(results[i]));
    assert.equal(git(cwd, ["rev-parse","HEAD"]), head);
    assert.equal((await readFile(join(cwd,"second.txt"),"utf8")).trim(),"edit " + i);
    assert.deepEqual(await readFile(join(cwd,"draft " + i + ".bin")), Buffer.from([0,i,255]));
    assert.equal(git(cwd, ["ls-files","--others","--exclude-standard"]), "draft " + i + ".bin");
  }
  assert.equal(git(dir, ["stash","list","--format=%H"]), prior);
});

test("an interrupted snapshot cannot be silently skipped or block a different worker", async () => {
  const { tasks:[left, right], head } = await example(2);
  const cwd = left.worktree_path;
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "draft to recover"]);
  const saved = git(cwd, ["rev-parse", "HEAD"]);
  git(cwd, ["update-ref", "refs/worktree/supervisor-rebase", saved]);
  assert.equal(rebaseWorktree(left, head).error, "rebase_in_progress");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), saved);
  assert.equal(rebaseWorktree(right, head).ok, true);
  assert.equal(git(cwd, ["rev-parse", "refs/worktree/supervisor-rebase"]), saved);
});

test("a red author can repair an owned conflict with unpublished edits and committed new tests", async () => {
  const {task,cwd,dir,target} = await privateReturnExample();
  await writeFile(join(cwd,"added.txt"),"case\n");
  git(cwd,["add","added.txt"]);
  git(cwd,["commit","-qm","regression"]);
  const head=git(cwd,["rev-parse","HEAD"]);
  await writeFile(join(cwd,"first.txt"),"new author changes\n");
  const draft = rebaseWorktree({...task,owned_paths:[...task.owned_paths,join(dir,"added.txt")]},target,{returnConflict:true});
  assert.ok(draft.ok,JSON.stringify(draft));
  assert.deepEqual(draft.conflict_draft,["first.txt"]);
  assert.equal(git(cwd,["rev-parse",draft.backup+"^1"]),head);
  assert.equal(git(cwd,["show",draft.backup+":first.txt"]),"new author changes");
  assert.match(await readFile(join(cwd,"first.txt"),"utf8"),/new author changes/);
  assert.equal(await readFile(join(cwd,"added.txt"),"utf8"),"case\n");
  assert.equal(git(cwd,["rev-parse","HEAD"]),target);
  assert.equal(git(cwd,["diff","--cached","--name-only"]),"");
  assert.equal(git(dir,["status","--porcelain"]),"");
});

test("unowned additions cannot pass through the private draft; unstaged work survives", async () => {
  const {task,cwd,target} = await privateReturnExample();
  await writeFile(join(cwd,"foreign.txt"),"outside\n");
  git(cwd,["add","foreign.txt"]);
  git(cwd,["commit","-qm","foreign"]);
  const head=git(cwd,["rev-parse","HEAD"]);
  await writeFile(join(cwd,"first.txt"),"unpublished edits\n");
  assert.equal(rebaseWorktree(task,target,{returnConflict:true}).error,"rebase_conflict");
  assert.equal(git(cwd,["rev-parse","HEAD"]),head);
  assert.equal((await readFile(join(cwd,"first.txt"),"utf8")).trim(),"unpublished edits");
  assert.equal(git(cwd,["diff","--cached","--name-only"]),"");
});

async function privateReturnExample(binary = false) {
  const home = await tempHome("supervisor-conflict-draft-");
  const {dir} = await makeRepo(join(home, "repo"));
  const base = git(dir, ["rev-parse", "HEAD"]);
  const cwd = join(home, "draft");
  git(dir, ["worktree", "add", "-q", "-b", "worker/example", cwd, base]);
  for (const [path, word] of [[cwd, "author"], [dir, "upstream"]]) {
    await writeFile(join(path, "first.txt"), word + (binary ? "\0" : "") + "\n");
    git(path, ["commit", "-qam", word]);
  }
  const task = { id:"example", workspace_kind:"git_worktree", project_root:dir, worktree_path:cwd,
    base_commit:base, owned_paths:[join(dir,"first.txt")], acceptance:["git diff --check"] };
  return { task, dir, cwd, head:git(cwd, ["rev-parse", "HEAD"]), target:git(dir, ["rev-parse","HEAD"]) };
}

test("only the same author's private worktree receives a recoverable unstaged text conflict", async () => {
  const {task, dir, cwd, head, target} = await privateReturnExample();
  assert.equal(rebaseWorktree(task, target).error, "rebase_conflict");
  for (const change of [{owned_paths:["second.txt"]}, {acceptance:[]}, {id:"other"}]) {
    assert.equal(rebaseWorktree({...task,...change}, target, {returnConflict:true}).error, "rebase_conflict");
    assert.equal(git(cwd, ["rev-parse","HEAD"]), head);
    assert.equal(git(cwd, ["status","--porcelain"]), "");
  }
  const result = rebaseWorktree(task, target, {returnConflict:true});
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.conflict_draft, ["first.txt"]);
  assert.equal(git(cwd, ["rev-parse",result.backup]), head);
  assert.equal(git(cwd, ["rev-parse","HEAD"]), target);
  assert.equal(git(cwd, ["diff","--cached","--name-only"]), "");
  assert.equal(git(cwd, ["diff","--name-only"]), "first.txt");
  assert.match(await readFile(join(cwd,"first.txt"),"utf8"), /<<<<<<< [\da-f]+[\s\S]*upstream[\s\S]*=======[\s\S]*author[\s\S]*>>>>>>> /);
  assert.throws(() => git(cwd, ["diff", "--check"]));
  assert.equal(git(dir, ["status","--porcelain"]), "");
  assert.equal(git(dir, ["rev-parse","HEAD"]), target);
  assert.equal((await readFile(join(dir,"first.txt"),"utf8")).trim(), "upstream");
});

test("binary conflicts are never converted to editable text drafts", async () => {
  const {task, cwd, head, target} = await privateReturnExample(true);
  assert.equal(rebaseWorktree(task, target, {returnConflict:true}).error, "rebase_conflict");
  assert.equal(git(cwd, ["rev-parse","HEAD"]), head);
  assert.equal(git(cwd, ["status","--porcelain"]), "");
});
