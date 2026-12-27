import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlockPressure } from "../../src/domain/unlock-order.js";
import { nextCargoTurn, takeCargoTurn } from "../../src/infra/cargo-turn.js";
const pending = (id, ...depends_on) => ({ id, depends_on, status: "deferred" });
const root = id => ({ id, status: "running", worker_id: id, run: 3 });

test("only an unambiguous open root gains the downstream weight, including a diamond exactly once", () => {
  const tasks = [root("A"), root("B"), { id: "done", status: "landed" },
    pending("L", "A", "done"), pending("R", "A"), pending("both", "L", "R"),
    pending("mixed", "both", "B"), pending("more", "mixed"), pending("x", "y"), pending("y", "x", "A"),
    pending("missing", "A", "bad"), pending("C"), pending("D", "C"), { ...pending("gate", "A"), manual_check: true }];
  assert.deepEqual([...unlockPressure(tasks)].sort(), [["A", 3], ["C", 1]]);
  assert.equal(unlockPressure([...tasks, tasks[0]]).size, 0);
  const chain = [root("0")];
  for (let i = 1; i <= 20000; i++) chain.push(pending(String(i), String(i-1)));
  assert.equal(unlockPressure(chain).get("0"), 20000);
});

test("a gate cannot overtake an integration, a live lease or the oldest unpaid check twice", () => {
  const normal = { kind: "acceptance" }, gate = { ...normal, pressure: 83 }, merge = { kind: "integration" };
  assert.equal(nextCargoTurn([normal, gate, { ...gate }]), gate);
  assert.equal(nextCargoTurn([normal, gate, merge]), merge);
  assert.equal(nextCargoTurn([normal, { ...gate, started: 1 }, merge]).started, 1);
  assert.equal(nextCargoTurn([{ ...normal, owed: 1 }, gate, merge]).owed, 1);
  assert.equal(nextCargoTurn([normal, gate, {}]), normal);
});

test("independent hosts read the live graph once and schedule one gate, then FIFO, with no cross-attempt boost", { timeout: 12000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "turn-graph-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "data");
  mkdirSync(join(home, "queues"));
  const path = join(home, "queues", "test.json");
  const tasks = [root("A"), root("B"), root("C"), root("D"), pending("X", "B"), pending("Y", "X"),
    pending("Z", "C"), pending("U", "D"), pending("V", "U"), pending("W", "V")];
  writeFileSync(path, JSON.stringify({ tasks }));
  const start = (taskId, run = 3) => takeCargoTurn("target", () => false, dir, { sessionId: "test", taskId, run });
  const held = await start("other");
  const order = [];
  const take = (...args) => start(...args).then(end => { order.push(args[0]); end(); });
  const wait = [take("A"), take("D", 1), take("C"), take("B")];
  writeFileSync(path, "changed");
  held();
  await Promise.all(wait);
  assert.deepEqual(order, ["B", "A", "C", "D"]);
});
