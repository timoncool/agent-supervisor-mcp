# Running the rolling harness

This is checkout code, not another MCP server or npm installation. Use Node 24,
Git and the dependencies installed by `npm ci` in the checkout. The dispatcher
can start **real workers**. The tests below run offline in disposable projects.

## Test first

From the checkout root:

```sh
node --test "examples/rolling-queue/test/*.test.*" examples/rolling-queue/queue.test.mjs
```

For a hidden Windows run from PowerShell, keeping stdout/stderr outside the checkout:

```powershell
$log = Join-Path ([IO.Path]::GetTempPath()) ("rolling-" + [guid]::NewGuid())
$p = Start-Process -FilePath (Get-Command node.exe).Source -WindowStyle Hidden -PassThru -Wait `
  -ArgumentList '--test','examples/rolling-queue/test/*.test.*','examples/rolling-queue/queue.test.mjs' `
  -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
Get-Content "$log.out" -Tail 12
if ($p.ExitCode) { Get-Content "$log.err"; throw "Tests failed: $log.out" }
```

The Git integration suite performs real worktree, index and ref operations on
temporary repositories. It can take significantly longer than the in-memory
tests. The filesystem must support hard links, junctions and symbolic links.
An isolated fake CLI and a synthetic routing policy are set by
[test/isolate.mjs](test/isolate.mjs); no provider login is needed.

## Configure one queue

Set the same **absolute** `SUPERVISOR_HOME` in the service, CLI, board and
harness. Keep it private, outside Git. Copy [model-policy.example.json](model-policy.example.json)
to `$SUPERVISOR_HOME/model-policy.json` and configure the routes and ceilings.
Use a trusted checkout; its relative [package CLI](../../src/interface/bin/cli.js)
handles preflight, create and get. No global command shim is required.
A separate standalone Codex review needs `CODEX_JS` pointing to its JavaScript
CLI and a configured `CODEX_HOME`; the rolling owner does not automatically
perform review or landing.

Start with an existing **approved** session and its exact policy revision in
that Supervisor database. The following files show the minimum shape for one
project. Replace all angle-bracket values. Use canonical absolute paths, a clean
Git checkout on a branch, UTF-8 without BOM, unique case-insensitive IDs, and
the full Git commit. In the commands below, `Q` is the absolute path to
`$SUPERVISOR_HOME/queues/demo.json` and suffixes are appended to that path.
Do not use the README's status-only sample as an execution queue.

**Q**:

```json
{
  "active": true, "provider_limits": {"codex": 2}, "maxAwaitingLead": 2,
  "tasks": [{
    "id": "FORM", "status": "deferred", "phase": "registered",
    "runner": "codex", "model": "<standard model>", "cwd": "<repo>",
    "session_id": "<session>", "brief": "<home>/briefs/FORM.json",
    "owned_paths": ["form.js"], "depends_on": []
  }]
}
```

**Q.wake.json** (replace the example revision too):

```json
{
  "version": 1, "enabled": true, "queue": "<Q>", "epoch": "<fresh unique epoch>",
  "independentFlow": true, "primary_session_id": "<session>",
  "bindings": [{"cwd": "<repo>", "session_id": "<session>", "policy_revision": 0}]
}
```

**$SUPERVISOR_HOME/briefs/FORM.json** (use a real task and its actual tests):

```json
{
  "id": "FORM", "session": {"id": "<session>"}, "cwd": "<repo>",
  "runner": "codex", "worker_profile": "standard", "model": "<standard model>",
  "reasoning_effort": "<standard effort>", "title": "FORM: validate fields",
  "goal": {"objective": "Reject empty fields"},
  "task": "Implement validation in form.js. Run node --test form.test.js",
  "owned_paths": ["form.js"], "workspace": {"kind": "git_worktree", "base_ref": "<commit>"},
  "sandbox": {"mode": "workspace-write", "network_access": false,
    "allowed_commands": ["node --version", "node --test form.test.js"], "writable_roots": []},
  "context": {"files": [{"path": "<repo>/form.test.js"}], "contracts": []},
  "acceptance": {"commands": ["node --test form.test.js"]}
}
```

Create private directories **Q.approvals** and **Q.approval-delivery**.
Keep the queue and reviewed files under operator control; these are authority
inputs, not worker-writable scratch files. Run from the checkout root:

```sh
Q="$SUPERVISOR_HOME/queues/demo.json"
H=examples/rolling-queue
node "$H/queue-owner.mjs" --queue "$Q"
```

There may be only one owner. Run the next command from another terminal with
the same environment if the owner remains active. It may exit when no work is
runnable. Approval delivery and verified landing events can wake it again.

## From QA to dispatch

```sh
node "$H/queue-owner.mjs" --queue "$Q" --wait-qa
# Subsequent reads: append --after <cursor-returned-by-the-previous-read>
```

Only independently reviewed inputs should be approved. A QA_READY event carries
the task ID, key, brief hash and parent evidence. It is **not** approval.
For an approved event, stage the following JSON in
`Q.approvals/FORM-<stage>.tmp`. Set stage to `QA` plus the first eight hex
characters of the event key, uppercased. Hash raw bytes with SHA-256
(lowercase hex), including any final newline. Context hashes are ordered.
Only list actual, approved extra files in `refresh.inputs`, as
`{"path":"<absolute path>","sha256":"<digest>"}`.

```json
{
  "approved": true, "id": "FORM", "queue": "<Q>", "cwd": "<repo>",
  "brief": "<home>/briefs/FORM.json", "brief_sha256": "<brief digest>",
  "base_ref": "<commit>", "runner": "codex", "model": "<standard model>",
  "owned_paths": ["form.js"], "depends_on": [], "writable_roots": [],
  "acceptance": {"commands": ["node --test form.test.js"]},
  "context_sha256": ["<test file digest>"], "qa_key": "<event key>",
  "refresh": {"allow_descendant": true, "probe_commands": ["node --version"], "inputs": []}
}
```

Atomically publish **Q.approval-delivery/manifest.json** in the same directory.
Use an increasing generation for each changed manifest. The version hash is of
the exact bytes of **Q.wake.json**, not a hash of its parsed object.

```json
{
  "version": 1, "enabled": true, "generation": 1, "queue": "<Q>",
  "epoch": "<same epoch>", "versionHash": "<wake digest>",
  "entries": [{"id": "FORM", "stage": "<stage>", "stage_sha256": "<staged digest>",
    "qa_key": "<event key>", "versionHash": "<wake digest>"}]
}
```

```sh
node "$H/queue-approval-delivery.mjs" --queue "$Q" --start
node "$H/queue-approval-delivery.mjs" --queue "$Q" --status
node "$H/status.mjs" "$Q"
# To stop delivery only (not existing workers):
node "$H/queue-approval-delivery.mjs" --queue "$Q" --stop
```

The detached delivery service publishes existing decisions. It does not
generate or expand them. The owner rechecks admission, reservations, repository
state, session and preflight before dispatch. A probe ID is not a coding ID.
Changed inputs require a fresh decision. The [delivery test](test/queue-approval-delivery.test.mjs)
exercises the staging protocol, denial, renewal and receipt recovery.

## Landing, handoff and failures

After independent review, land through the normal Supervisor flow. The landing
caller can signal the harness after the database receipt is committed:

```sh
node "$H/queue-refill.mjs" --notify-landed "<worker-id>"
```

This does not perform a merge or assert success. It checks the actual worker,
attempt, receipt and Git evidence and notifies only a matching queue.
Duplicate notices may yield zero. For controlled fast-forward integration see
[test/queue-integration.test.mjs](test/queue-integration.test.mjs); the signed
reservation, apply and finish operations are distinct from approval delivery.

Never delete a live lock to replace the owner. Graceful shutdown uses SIGINT
or SIGTERM. For live transfer use the operator-signed protocol documented
beside `ownerRelease()` in [queue-owner.mjs](queue-owner.mjs) and tested in
[test/queue-owner-handoff.test.mjs](test/queue-owner-handoff.test.mjs).
Pin the reviewed release and recipient; only the signed acknowledgement
confirms transfer. Keep that policy file stable across one release.
Investigate an ambiguous submission by its original task/worker and the
database before any recovery. A lost reply is not permission to create again.

The sample contains no production registrations, queued data, private keys,
incident-specific repair permissions or existing session credentials.
The CROSS vendor-pin example uses synthetic Cargo packages; it does not
approve unfamiliar dependency graphs by analogy.
