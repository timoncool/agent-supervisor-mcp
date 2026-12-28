// Read-only: no polling, no recovery, no model request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { supervisorRoot } from "../../src/infra/paths.js";
import { leadSnapshot } from "./snapshot.mjs";

const file = process.argv[2];
if (!file) throw Error("Usage: node examples/rolling-queue/status.mjs <queue.json>");
const read = path => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
const queue = read(file);
let dispatcher = null;
try {
  const { pid } = read(file + ".dispatcher.lock");
  if (Number.isSafeInteger(pid) && pid > 0) {
    process.kill(pid, 0);
    dispatcher = true;
  }
} catch (error) {
  if (["ENOENT", "ESRCH"].includes(error.code)) dispatcher = false;
}
const db = new DatabaseSync(join(supervisorRoot, "data", "supervisor.sqlite"), { readOnly: true });
try {
  const get = db.prepare(`SELECT id, status, run_count, landed_at, landed_head,
    json_extract(acceptance_results,'$.run') AS check_run,
    json_extract(acceptance_results,'$.finished_at') AS check_finished,
    json_extract(acceptance_results,'$.status') AS check_status FROM tasks WHERE id=?`);
  db.exec("BEGIN");
  const report = leadSnapshot(queue, id => get.get(id), dispatcher);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} finally {
  db.close();
}
