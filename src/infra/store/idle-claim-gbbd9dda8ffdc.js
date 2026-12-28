import {randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {ACTIVE_STATUSES} from "../../domain/status.js";

function dead(pid) {
  if (!Number.isSafeInteger(pid) || pid<=0 || pid>0x7fffffff) return false;
  try { process.kill(pid,0); }
  catch (error) { return error.code==="ESRCH"; }
  return false;
}

function terminal(db,row,expected,claim) {
  if (!claim || !expected.token || expected.token!==claim.token || expected.owner_pid!==claim.owner_pid ||
      ["run_count","project_root","base_commit","completed_at","status","worktree_path","exit_code","acceptance_results","acceptance"]
        .some(field=>expected[field]!==row[field]) ||
      !["completed","failed"].includes(row.status) || row.phase!=null || !Number.isInteger(row.exit_code) ||
      !Number.isSafeInteger(row.run_count) || row.run_count<1 || !row.completed_at || !row.base_commit ||
      !Number.isFinite(Date.parse(row.completed_at))) return false;
  const runs=db.prepare("SELECT * FROM runs WHERE task_id=? AND (attempt>=? OR finished_at IS NULL)")
    .all(row.id,row.run_count);
  const [run]=runs;
  if (runs.length!==1 || run.attempt!==row.run_count || run.id!=="run-"+row.id+"-"+row.run_count ||
      run.run_status!==row.status || run.base_sha!==row.base_commit || !run.finished_at ||
      !Number.isFinite(Date.parse(run.finished_at)) || run.finished_at!==expected.finished_at || run.worktree_path!==row.worktree_path) return false;
  const acceptance=JSON.parse(row.acceptance_results??"null");
  if ((acceptance || JSON.parse(row.acceptance??"null")?.length) &&
      (acceptance?.run!==row.run_count || !["passed","failed","cancelled","interrupted"].includes(acceptance.status)))
    return false;
  return true;
}

// Called under BEGIN IMMEDIATE. Recovery never creates a missing claim and
// never substitutes a different run or a newer cleanup claim.
export function claimIdleLocked(db,taskId,expected) {
  const row=db.prepare("SELECT * FROM tasks WHERE id=?").get(taskId);
  const claim=db.prepare("SELECT * FROM run_claims WHERE task_id=?").get(taskId);
  if (!row || ACTIVE_STATUSES.has(row.status) ||
      (["completed","failed"].includes(row.status) && row.exit_code==null) ||
      JSON.parse(row.acceptance_results??"null")?.status==="running" ||
      (expected && !terminal(db,row,expected,claim)) || (claim && !dead(claim.owner_pid))) return null;
  const token=randomUUID();
  db.prepare("INSERT INTO run_claims VALUES (?,?,?) ON CONFLICT(task_id) DO UPDATE SET token=excluded.token,owner_pid=excluded.owner_pid")
    .run(taskId,token,process.pid);
  return token;
}

export function releaseLocked(db,taskId,token) {
  return db.prepare("DELETE FROM run_claims WHERE task_id=? AND token=?").run(taskId,token);
}

export function idleCandidates(db,roots) {
  const allowed=new Set(roots.map(p=>resolve(p).toLowerCase()));
  return db.prepare("SELECT t.id,t.project_root,t.run_count,t.base_commit,t.completed_at,t.status,t.worktree_path,t.exit_code,t.acceptance,t.acceptance_results,c.token,c.owner_pid,r.finished_at FROM run_claims c JOIN tasks t ON t.id=c.task_id JOIN runs r ON r.task_id=t.id AND r.attempt=t.run_count WHERE t.status IN ('completed','failed') AND t.exit_code IS NOT NULL AND t.phase IS NULL").all()
    .filter(r=>r.project_root && allowed.has(resolve(r.project_root).toLowerCase()) && dead(r.owner_pid));
}

export function recoverIdleClaim(db,expected) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const token=claimIdleLocked(db,expected.id,expected);
    if (token && releaseLocked(db,expected.id,token).changes!==1) throw Error("claim_changed");
    db.exec("COMMIT");
    return !!token;
  } catch(error) { db.exec("ROLLBACK"); throw error; }
}
