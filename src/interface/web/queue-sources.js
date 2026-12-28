import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { TASK_STATUSES } from "../../domain/status.js";
import { dbPath, supervisorRoot } from "../../infra/paths.js";
import { runIdFor } from "../../infra/store/db.js";

const checks = new Set(["pending", "running", "passed", "failed", "interrupted", "cancelled"]);

function isSha(value) {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function confirmedTime(value) {
  if (!isTimestamp(value) || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const date = value.slice(0, 10);
  return new Date(date).toISOString().startsWith(date) ? value : null;
}

function parseRecord(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function confirmedLand(worker) {
  const event = worker.delivery?.payload;
  if (!event || (event.run != null && event.run !== worker.run_count) ||
      !isSha(worker.landed_head) || event.head !== worker.landed_head ||
      !worker.landed_branch?.trim() || event.branch !== worker.landed_branch ||
      !isTimestamp(worker.landed_at) || event.landed_at !== worker.landed_at ||
      !sameRoot(event.target, worker.project_root)) return false;
  const manual = event.manual_integration;
  if (event.source === "manual_integration") {
    return manual?.run === worker.run_count && manual.head === event.head &&
      isSha(manual.base) && isSha(manual.worker) && manual.acceptance != null &&
      typeof manual.evidence === "string" && !!manual.evidence.trim();
  }
  if (manual != null) return false;
  if (event.source === "patch_equivalent") {
    // The list holds worker commits; head is their equivalent on the target branch.
    return Array.isArray(event.already_landed) && event.already_landed.length > 0 && event.already_landed.every(isSha);
  }
  return event.source === "git_land";
}

// The optional scheduling database is diagnostic only. Empty or legacy
// tickets and a busy, stale or missing store never change the worker verdict.
export function readBuildTurns(path = join(supervisorRoot, "data", "cargo-turns.sqlite"), now = Date.now()) {
  let db;
  try {
    if (!existsSync(path) || !lstatSync(path).isFile()) return new Map();
    db = new DatabaseSync(path, { readOnly: true, timeout: 30 });
    const grouped = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_group'").get();
    // An offer only means "eligible". Count a group ONLY while a holder
    // of this exact target is actually building it. No token leaves SQLite.
    const rows = db.prepare(`SELECT m.task_id, m.attempt, m.kind, m.started, m.enqueued
      ${grouped ? ",g.begun,g.size,owner.started AS holder" : ""}
      FROM turns t JOIN turn_info m USING(token)
      ${grouped ? `LEFT JOIN turn_group g ON g.member=t.token
        LEFT JOIN turns leader ON leader.token=g.leader AND leader.target=t.target AND leader.expires>$now
        LEFT JOIN turn_info owner ON owner.token=leader.token AND owner.kind='acceptance'` : ""}
      WHERE t.expires>$now AND m.task_id IS NOT NULL`).all({ $now: now });
    const result = new Map();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.attempt) || row.attempt < 1 || !Number.isSafeInteger(row.enqueued) ||
          row.enqueued > now || !["integration", "acceptance"].includes(row.kind)) continue;
      const key = row.task_id + ":" + row.attempt;
      const valid = row.started === null || Number.isSafeInteger(row.started) && row.started >= row.enqueued && row.started <= now;
      const inGroup = row.kind === "acceptance" && Number.isSafeInteger(row.size) && row.size >= 2 &&
        Number.isSafeInteger(row.begun) && row.begun >= row.enqueued && row.begun <= now &&
        Number.isSafeInteger(row.holder) && row.holder <= row.begun;
      result.set(key, !valid || result.has(key) ? null : inGroup ? {
        stage: "group", kind: row.kind, size: row.size, since: new Date(row.begun).toISOString()
      } : {
        stage: row.started === null ? "waiting" : "active", kind: row.kind, since: new Date(row.started ?? row.enqueued).toISOString()
      });
    }
    return result;
  } catch { return new Map(); }
  finally { db?.close(); }
}

function readSnapshot(ids, sessions) {
  if ((!ids.size && !sessions.length) || !existsSync(dbPath)) return null;
  let db;
  let workers, events;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("BEGIN");
    const scope = JSON.stringify(sessions);
    workers = db.prepare(`
      SELECT t.id, t.title, t.worker, t.project_root, t.followup_of, t.session_id,
             t.model, t.sandbox, t.owned_paths, t.base_commit, s.id AS known_session,
             t.guard_policy,
             t.session_policy_revision, s.policy_revision, t.status, t.run_count,
             t.acceptance_results, t.landed_at, t.landed_head, t.landed_branch
      FROM tasks t LEFT JOIN sessions s ON s.id = t.session_id
      WHERE t.id IN (
        SELECT value FROM json_each(?)
        UNION SELECT id FROM tasks WHERE session_id IN (SELECT value FROM json_each(?))
          AND (status IN ('queued','running') OR (status = 'completed' AND
            CASE WHEN json_valid(acceptance_results) THEN
              json_extract(acceptance_results,'$.run') = run_count AND
              json_extract(acceptance_results,'$.status') IN ('pending','running') END))
      )`).all(JSON.stringify([...ids]), scope);
    const runs = workers.filter(w => w.run_count > 0).map(w => [w.id, runIdFor(w.id, w.run_count)]);
    events = db.prepare(`
      SELECT e.task_id, e.seq, e.created_at, e.event_type, e.payload
      FROM json_each(?) r CROSS JOIN task_events e ON e.task_id = json_extract(r.value, '$[0]')
        AND e.run_id = json_extract(r.value, '$[1]')
      -- A visible type predicate selects the receipt index before reading
      -- payloads. Keep the actor pairs and all original sequence guards.
      WHERE e.event_type IN ('supervisor.landed','lead.rework','lead.review_ok','lead.note')
        AND likely(e.seq BETWEEN 1 AND 9007199254740991) AND (
        (e.event_type = 'supervisor.landed' AND e.actor = 'supervisor')
         OR (e.event_type IN ('lead.rework','lead.review_ok','lead.note') AND e.actor = 'lead'))
      ORDER BY e.task_id, e.seq`).all(JSON.stringify(runs));
    db.exec("COMMIT");
  } catch (error) {
    // A locked or not-yet-initialized store cannot attest to any delivery.
    if (error.code === "ERR_SQLITE_ERROR" &&
        /database (?:table )?is (?:busy|locked)|unable to open database file|no such (?:table|column)|disk I\/O error|not a database|database disk image is malformed/i.test(error.message)) {
      return null;
    }
    throw error;
  } finally {
    db?.close();
  }
  const byId = new Map(workers.map(worker => [worker.id, worker]));
  for (const worker of workers) {
    worker.guard = parseRecord(worker.guard_policy);
    if (sessions.includes(worker.session_id)) worker.owned = parseRecord(worker.owned_paths);
    worker.result = parseRecord(worker.acceptance_results);
    worker.decisions = [];
  }
  for (const event of events) {
    const worker = byId.get(event.task_id);
    const payload = parseRecord(event.payload);
    if (payload?.type !== event.event_type || !Number.isSafeInteger(event.seq) || event.seq < 1) continue;
    const at = confirmedTime(event.created_at);
    if (event.event_type === "supervisor.landed") {
      const previous = worker.delivery;
      worker.delivery = { seq: event.seq, payload, at };
      if (previous?.confirmed && previous.seq > (worker.rework?.seq ?? 0)) worker.delivery.at = previous.at;
      worker.delivery.confirmed = confirmedLand(worker);
    } else if (Number.isSafeInteger(payload.run) && payload.run === worker.run_count) {
      if (event.event_type === "lead.rework") {
        const repeated = worker.rework && !(worker.delivery?.confirmed && worker.delivery.seq > worker.rework.seq);
        worker.rework = { seq: event.seq, at: repeated ? worker.rework.at : at };
      } else if (at) {
        worker.decisions.push({ payload, at });
      }
    }
  }
  return byId;
}

function sameRoot(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !isAbsolute(left) || !isAbsolute(right)) return false;
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const briefsDir = join(supervisorRoot, "briefs");
const briefCache = new Map();

function fileVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function readStableFile(file, version) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fileVersion(fstatSync(fd, { bigint: true })) !== version) return null;
    const bytes = readFileSync(fd);
    if (fileVersion(fstatSync(fd, { bigint: true })) !== version ||
        fileVersion(lstatSync(file, { bigint: true })) !== version) return null;
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function localBrief(path) {
  if (!isAbsolute(path) || !path.endsWith(".json") || path.includes("\0")) return null;
  const child = relative(briefsDir, path);
  if (isAbsolute(child) || child.includes(":") || child.split(sep).includes("..")) return null;
  const file = join(briefsDir, child);
  try {
    let dir = briefsDir;
    if (!lstatSync(dir).isDirectory()) return null;
    for (const part of child.split(sep).slice(0, -1)) {
      dir = join(dir, part);
      if (!lstatSync(dir).isDirectory()) return null;
    }
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) return null;
    const version = fileVersion(stat);
    const cached = briefCache.get(file);
    if (cached?.version === version) return cached.binding;
    if (!sameRoot(realpathSync.native(file), join(realpathSync.native(supervisorRoot), "briefs", child))) return null;
    const brief = parseRecord(readStableFile(file, version)?.toString("utf8"));
    if (!brief?.title) return null;
    const binding = {
      title: brief.title, cwd: brief.cwd, followup_of: brief.followup_of, session_id: brief.session_id,
      session_policy_revision: brief.session_policy_revision,
      session: { id: brief.session?.id, policy_revision: brief.session?.policy_revision }
    };
    briefCache.set(file, { version, binding });
    if (briefCache.size > 2048) briefCache.delete(briefCache.keys().next().value);
    return binding;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY", "ELOOP", "ENAMETOOLONG", "EINVAL"].includes(error.code)) return null;
    throw error;
  }
}

function identifier(value) {
  return typeof value === "string" && !!value && value.trim() === value && !value.includes("\0");
}

function localPath(path) {
  if (!identifier(path) || !isAbsolute(path) || /^[\\/]{2}/.test(path)) return false;
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(":"))) return false;
  return !path.split(/[\\/]/).some(part => part === "." || part === "..");
}

function configuration(value) {
  const config = parseRecord(value);
  if (!config || !identifier(config.file) || !/^[^\\/:]+\.json$/.test(config.file) ||
      ![config.name, config.primary, config.service].every(identifier) ||
      config.primary === config.service || !localPath(config.root)) return null;
  return config;
}

const board = configuration(process.env.SUPERVISOR_QUEUE_RECEIPTS);

function plainDirectory(path) {
  if (!localPath(path)) return false;
  const dir = resolve(path);
  let current = parse(dir).root;
  for (const part of dir.slice(current.length).split(sep)) {
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) return false;
  }
  return sameRoot(realpathSync.native(dir), dir);
}

function documentBytes(dir, name) {
  const file = join(dir, name);
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !sameRoot(realpathSync.native(file), file)) return null;
  const bytes = readStableFile(file, fileVersion(stat));
  return bytes && sameRoot(realpathSync.native(file), file) ? bytes : null;
}

function stringList(value) {
  return Array.isArray(value) && value.every(identifier);
}

function consistentSource(source, session, revision, parent) {
  return [source.queue_id, source.queue_name, typeof source.queue === "string" ? source.queue : source.queue?.name,
    source.queue?.id].every(name => name == null || name === board.name) &&
    [source.queue_file, source.queue?.file].every(file => file == null || file === board.file) &&
    [source.session_id, typeof source.session === "string" ? source.session : source.session?.id]
      .every(id => id == null || id === session) &&
    [source.session_policy_revision, source.policy_revision, source.session?.policy_revision]
      .every(value => value == null || value === revision) &&
    (source.followup_of === undefined || source.followup_of === parent);
}

function readPair(stem) {
  const reserved = parseRecord(documentBytes(board.root, stem + ".reservation.json")?.toString("utf8"));
  const receipt = parseRecord(documentBytes(board.root, stem + ".receipt.json")?.toString("utf8"));
  if (!reserved || !receipt) return null;
  const { id, runner, model, base_ref, preflight_id, brief_sha256, owned_paths, read_paths, depends_on } = reserved;
  const { worker_id, sql } = receipt;
  if (!identifier(id) || !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(id) ||
      ![runner, model, preflight_id, worker_id].every(identifier) || reserved.isolated_dispatch !== true ||
      !localPath(reserved.cwd) || !localPath(reserved.brief) || basename(reserved.brief) !== id + ".json" ||
      !sameRoot(reserved.brief, join(briefsDir, id + ".json")) ||
      !isTimestamp(reserved.created_at) || !isSha(base_ref) ||
      typeof brief_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(brief_sha256) ||
      ![owned_paths, read_paths, depends_on].every(stringList) || !owned_paths.length ||
      sql?.id !== worker_id || ![board.primary, board.service].includes(sql.session_id) ||
      sql.base_commit !== base_ref || !Number.isSafeInteger(sql.run_count) || sql.run_count < 1 ||
      !TASK_STATUSES.includes(sql.status) || !identifier(sql.title) ||
      !(sql.started_at === null || isTimestamp(sql.started_at)) ||
      !(sql.pid === null || (Number.isSafeInteger(sql.pid) && sql.pid > 0)) ||
      !(sql.followup_of === null || identifier(sql.followup_of))) return null;
  const fields = ["id", "brief", "cwd", "runner", "model", "owned_paths", "read_paths", "depends_on",
    "base_ref", "preflight_id", "brief_sha256", "created_at", "isolated_dispatch"];
  if (!fields.every(key => isDeepStrictEqual(reserved[key], receipt[key]))) return null;

  if (!plainDirectory(briefsDir)) return null;
  const bytes = documentBytes(briefsDir, id + ".json");
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== brief_sha256.toLowerCase()) return null;
  const brief = parseRecord(bytes.toString("utf8"));
  if (!brief || !localPath(brief.cwd) || !sameRoot(brief.cwd, reserved.cwd) || brief.runner !== runner || brief.model !== model ||
      brief.workspace?.base_ref !== base_ref || brief.preflight_id !== preflight_id ||
      brief.session?.id !== sql.session_id || !isDeepStrictEqual(brief.owned_paths, owned_paths) ||
      (brief.id != null && brief.id !== id)) return null;
  return { reserved, receipt, brief };
}

function readPairs() {
  const pairs = [];
  try {
    if (!plainDirectory(board.root)) return pairs;
    const files = new Set(readdirSync(board.root));
    for (const file of files) {
      if (!/^[^\\/:]+-dispatch\.reservation\.json$/.test(file)) continue;
      const stem = file.slice(0, -".reservation.json".length);
      if (!files.has(stem + ".receipt.json")) continue;
      try {
        const pair = readPair(stem);
        if (pair) pairs.push(pair);
      } catch (error) {
        if (!error.syscall && error.code !== "ERR_FS_FILE_TOO_LARGE") throw error;
        // An inaccessible half cannot attest a binding on this poll.
      }
    }
  } catch (error) {
    if (!error.syscall) throw error;
  }
  return pairs;
}

export { checks, isSha, isTimestamp, confirmedTime, parseRecord, readSnapshot, sameRoot, localBrief, identifier,
  localPath, board, stringList, consistentSource, readPairs, documentBytes, plainDirectory };
