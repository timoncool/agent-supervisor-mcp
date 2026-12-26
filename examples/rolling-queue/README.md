# Rolling queues / Очереди Supervisor

Run these examples from the fork checkout, not from an installed npm package.
[Run the rolling dispatcher and QA delivery service](HARNESS.md) for an
explicitly authorized queue. Imports and the status example below do not
dispatch workers or merge branches.
Use Node 22.13+ (Node 24 recommended for the TypeScript tests).

```sh
git clone --branch codex-supervisor https://github.com/timoncool/agent-supervisor-mcp.git
cd agent-supervisor-mcp
npm ci
npm --prefix web ci
npm run web:build
npm run web
```

Point the MCP client at `node /absolute/path/to/agent-supervisor-mcp/src/mcp-server.js`.
Set **the same absolute SUPERVISOR_HOME** for MCP, the board and the commands below.
Use a new empty directory to try the fork independently. Open
<http://127.0.0.1:7877/>. This does not replace a global npm installation.

## Profiles and return limits

* Optional: copy [model-policy.example.json](model-policy.example.json) to
  `SUPERVISOR_HOME/model-policy.json`. Pick models and effort levels supported
  by your provider. The example is not a pricing recommendation.
  Give `preflight_worker` and `create_worker` the same `worker_profile`:
  `standard`, `complex`, `mechanical` or `economy`. Explicit model and effort
  take priority. Routing a worker does not switch the lead or launch a reviewer.
  Scheduling limits in the sample are inputs for a caller, not global MCP quotas.
* Environment probes pin file hashes and check constraints without copying
  source bodies into the probe prompt. The worker receives its normal context.
* Optional: save the following as `SUPERVISOR_HOME/session-limits.json`:

```json
{"version":1,"maxReturns":{"demo":10,"single-pass":0}}
```

Each task in session `demo` gets its initial run plus ten returns. A rebase
does not reset the counter. The next resume fails with
`session_returns_exhausted`; inspect the result before deciding how to proceed.
A new follow-up task has its own counter. Omitted sessions have no such ceiling.
The file is reread on each claim. Keep real session names outside the repository.

## Check an existing queue

Put your queue under `SUPERVISOR_HOME/queues/demo.json`. Replace the sample
worker ID with one in your local Supervisor database. This is a **status**
example, not a complete worker brief.

```json
{
  "name": "demo",
  "provider_limits": {"codex": 3},
  "maxAwaitingLead": 3,
  "tasks": [
    {"id":"a","status":"done","worker_id":"replace-me","finished_at":"2026-01-01T12:00:00Z"},
    {"id":"b","status":"pending"}
  ]
}
```

```sh
node examples/rolling-queue/status.mjs /absolute/path/to/queues/demo.json
node --test examples/rolling-queue/queue.test.mjs web/queueFlow.test.mjs
```

The command reads an existing SQLite store without writing to it. It reports
missing IDs, current-run checks, active work, exceptions and the oldest results
waiting for a lead. A sibling `demo.json.dispatcher.lock` containing a PID
is a liveness hint, not proof of progress. A passing check is **not** a merge.
Before restarting anything, match IDs to the database and check the current diff.

## Integrating the helpers

* [queue-slots.mjs](queue-slots.mjs): create one `modelSlots(3, wake)` per
  pool. Call `pool.start(id)` once on admission. While waiting for checks,
  `slot.park(row, run)` frees a model slot only for matching detached acceptance
  (`row.acceptance` is the current check result). Keep the file reservations!
  Before review or repair, `await slot.reacquire(onWait)`, then call
  `leadHold(databasePath, workerId, run)`. A non-null reason stops continuation.
  Call `slot.finish()` in a finally block. Returning work has priority.
  The caller must still enforce dependencies, conflicting paths, a cap on
  parked work and the limit on results waiting for a lead.
* [structured-review.mjs](structured-review.mjs): explicitly calling
  `runCodexReview({cli,cwd,home,base,goal,task,ownedPaths})` runs a **real**
  read-only Codex review. Use the Codex CLI JavaScript entry point, the
  worktree, a configured Codex home and a trusted base commit. By default it
  reviews committed changes in `base...HEAD`, not uncommitted edits. Only
  send material you intend to share with the provider. Parse `JSON.parse(result.out)`
  only when `result.code === 0`; inspect its verdict and findings. Timeouts,
  missing final messages, blocked or inconsistent reports are not approvals.
  Run acceptance tests separately and verify the integrated result.

## Коротко по-русски

[Диспетчер и служба доставки допусков](HARNESS.md) запускаются отдельно
и работают только с явно подключённой очередью.
Соберите ветку командами выше и задайте один `SUPERVISOR_HOME` для MCP,
панели и команды `status.mjs`. Для эксперимента используйте отдельное хранилище.
Профили моделей и лимиты возвратов необязательны. Лимит задаётся по имени
сессии и считается на задачу без первого запуска. Без файла лимита нет.
Проба проверяет хеши, а содержимое файлов получает исполнитель.

Сверяйте номер запуска и результаты, начиная с самых старых. Пока идут
отдельные тесты, слот модели можно освободить, но файлы остаются за задачей.
Перед ревью или доработкой верните слот и проверьте, не остановил ли ведущий
этот запуск. Пустой или испорченный отчёт не означает успешное ревью.
Проверяйте команды, изменения тестов, весь diff и сценарий после интеграции.
Статус `done` сам по себе не означает `landed`.
