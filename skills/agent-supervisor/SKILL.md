---
name: agent-supervisor
description: Codex System и Agent Supervisor. По явной просьбе «через супервизор», «кодекс систем», «раздай воркерам», «прими работы» или «восстанови очередь» веди независимые пакеты через CLI или MCP с изоляцией worktree, проверкой и интеграцией. Не подменяй встроенных сабагентов Codex без запроса.
---

## Codex System · Astra 6.3 · 20.12.2026

Windows: при `privateLibTarget: true` сверяй исходную команду, фактическую `cargo_executed_command`, `cargo_private_target`, фильтры и результат. Режим только для независимых библиотечных тестов без потребителей общего артефакта. После вливания ссылайся на SHA, а не временную ветку.

`rejectBlockedDelivery: true` в политике сессии: явный отказ при пустом списке изменений и дереве Git, совпадающем с базой, возвращает `blocked_no_changes` до сборки. Это отказ, не успешная проверка. Проверяющие без выходных файлов, продолжения и обязательное ревью идут обычным путём.

В рабочем пространстве Codex System ($SUPERVISOR_HOME = каталог _as в его корне) приоритет у superpowers/cluster/CODEX-SYSTEM.md и _as/model-policy.json. Это отдельные процессы Supervisor, не встроенные сабагенты. Ведущий Codex Astra High, обычный работник Astra Medium. Для preflight_worker и create_worker используй одинаковый worker_profile: standard / complex / mechanical / economy. Явные model и reasoning_effort приоритетны; не копируй Sol из старого брифа. Нестандартные провайдеры не переназначай. Только в supervisor-autoreview.mjs: review_profile=critical для сложной проверки. Не передавай поля review_* прямому MCP.

Сначала node $SUPERVISOR_HOME/codex-system.mjs doctor и сверка по ID. Приёмка: фактические команды и exit codes текущего запуска, неверные или пропущенные тесты не засчитывать, дифф тестов и весь дифф, общий сценарий после интеграции. done не равно landed. Публикация отдельно от локального вливания.

**Как оценивать скорость.** Сверяй вливания за интервал и остаток открытых ТЗ, отдельно первые выдачи, повторы, ожидание и фактические проверки. Изменение лимита кодеров не решает затор сборки. Для Cargo совместимые работы собираются вместе, фильтры и результаты сохраняются по каждому ТЗ, сбой локализуется. Прогрев `--no-run` не тест. Не меняй команды, не чисти живой кэш и не запускай второго владельца. Сверь реально загруженную версию и события попытки, прежде чем объявлять выкатку.

**Автоочередь Codex System — один владелец, без дежурного чата.** Вход: полные проверяемые ТЗ с командами, границами записи, зависимостями, маршрутом и целевой веткой. Ведущий готовит эти ТЗ и проверяет итог перед выпуском. Между ними Supervisor сам проверяет контракты, запускает пробы, заполняет свободные места, проверяет результат, отправляет замечания тому же исполнителю, перепроверяет и вливает локально. При повторных неудачах — диагностика внутри Supervisor. Явные остановки, права и проверки не отменять.


Для общего символа в разных файлах укажи в новых заданиях один ключ `resources`, например `symbol:queue/publish`. Разные символы не сериализуй. При регистрации известную зависимость включи в `depends_on` и проверь владельца до старта. Если препятствие обнаружено позже, автор отмечает `blocked`, а в одном пункте `not_done` указывает «<путь от корня>:<строка> вне разрешённых путей», недостающее изменение и воспроизведение. Ожидание проверки хостом само по себе не блокер. Не выдавай права по тексту отчёта.

Для уже выданных ТЗ дополнительная связь `<queue>.inputs` — подсказка расписанию, не разрешение: версия 1, абсолютный путь `queue`, SHA-256 действующей политики `policy`, массив `links` с `consumer,contract,producer,source,path` (два ID, SHA-256 соответствующих ТЗ и принадлежащий поставщику файл). Укажи только проверенную связь, не угадывай владельца по имени файла. После вливания Supervisor сверяет попытку поставщика с БД и Git, обновляет базу и возвращает задачу прежнему автору с исходными тестами и правами.

Проверить doctor, worker_id + run по БД, рабочий SHA, привязку сессии и владельца. Для зарегистрированной активной очереди с включённым wake и проверенным целевым проектом без действующего диспетчера: `node _as/queue-owner.mjs --queue _as/queues/NAME.json --autonomous`. Если владелец уже работает, не стартовать второго. `node _as/queue-capacity.mjs _as/queues/NAME.json N` меняет число пишущих без остановки; без N — текущий лимит. Это не число отчётов, проверок и ожиданий. Не заводить ручные решения, не подменять БД и не дублировать resume/land. Отдельный `supervisor-autoreview.mjs --no-land` — ручной режим, не автопилот.

В режиме auto считай раунды по подтверждённым отчётам разных попыток одного исполнителя, ТЗ и версии политики, а не по числу запусков. На первых двух ревью замечания возвращаются автору. С третьего ревью только P2/P3 переходят в branch_review журнала задачи (файл <очередь>.cycle/<ID>.json, исходный отчёт — review_file). На финальном ревью ветки собери эти замечания по влитым задачам и проверь их по текущему коду. advisory не означает CLEAN или успешные тесты. P0/P1, незавершённое задание и провал обязательных проверок не переносятся. До вливания обязательны проверки точного кандидата на актуальной базе.

Для студий — CODEX-SYSTEM §3 и ~/.codex/skills/studio-iteration/SKILL.md только ведущему. Кто исследовал код через Serena, тот лично готовит замкнутый пакет. Команды приёмки из QUEUE дословно в task и acceptance.commands. Девять позиций — для проверки полноты, не обязательная форма. Цель — ноль разведки у работника; не добавлять ему глобальные скиллы, MCP, историю, эти инструкции и повторы его AGENTS. После сжатия сверить все ID с БД до выдачи.

# agent-supervisor

主线程负责拆包、定写集、准备环境、验收和合入。worker 只在自己的 worktree 里完成一个功能包，不负责编排，也不负责交付到远端。

## 什么时候用

适合能拆成几路、每路能单独验收的活，也适合耗时长、中途可能断、需要保留证据的工作。纯问答、单文件小改、需要频繁来回确认的活，主线程自己做更快。

## 15 个工具

| 阶段 | 工具 |
|---|---|
| 派单前 | `preflight_worker` |
| 派单 | `create_worker`、`resume_worker`、`cancel_worker` |
| 盯进度 | `poll_workers`、`wait_workers` |
| 收活 | `get_worker`、`get_worker_diff`、`ask_worker` |
| 交付 | `land_worker`、`verify_push`、`cleanup` |
| 批次 | `find_works`、`describe_session` |
| 审查 | `note_worker` |

参数全是 snake_case，写错名字会被直接拒绝，不会被悄悄忽略。失败的调用带 `isError` 和一个稳定的 `error` 码。`facts`、`review`、`get_artifact` 默认不开，要用时让用户设 `AGENT_SUPERVISOR_TOOLS=all`。

## 派单前必须确认

1. 先 `find_works`，确认没有重复派工。
2. 按功能闭环拆包，不按 DTO、方法或单个测试拆。每路要有清楚的输入、产出和 acceptance。
3. `owned_paths` 要覆盖完整写集：实现、测试、路由、注册表、DI、配置、迁移、i18n、模板接线都算。拿不准就给唯一模块目录。
4. 依赖必须提前放进 worktree，用 `workspace.setup`。前端链接 `node_modules` 并执行 `nuxi prepare`；后端初始化 submodule。不要等主线程事后补。
5. 写 worker 先用同一套参数跑 `preflight_worker`（带 `probe_commands`）。`get_worker` 的 `include: ["preflight"]` 必须是 `passed`，再把那个 task id 填进 `preflight_id`。只给 `acceptance` 的 preflight 只是试跑验收命令，不能代替环境预检。
6. 只要 worker 会 land，就必须有能证明结果的 acceptance。文件存在检查只能当附加条件。
7. `workspace-write` worker 不执行 `git add`、`git commit` 或 `amend`。验收通过后由主线程 `land_worker` 带 `commit_message` 代提交并落地。Git 干净、提交数量和提交信息由主线程在 land 后检查。
8. worker 不 push、不合并、不再派生 worker。`worker/<id>` 分支不是交付物。

## create_worker 的参数

顶层：`task`、`cwd`、`owned_paths`、`goal`、`title`、`followup_of`、`depends_on`、`preflight_id`、`runner`、`model`、`reasoning_effort`。其余按组放进对象：

```json
{
  "task": "背景、文档出处、完整写集、验证命令、输出格式",
  "cwd": "/repo",
  "owned_paths": ["src/feature", "test/feature"],
  "goal": { "objective": "一句话说清做完是什么样" },
  "session": { "id": "batch-1", "title": "补单测" },
  "workspace": {
    "setup": {
      "links": [{ "path": "node_modules", "source": "node_modules" }],
      "submodules": true,
      "commands": ["npx nuxi prepare"]
    }
  },
  "sandbox": { "allowed_commands": ["pnpm vitest run test/feature/*"] },
  "acceptance": { "commands": ["pnpm vitest run test/feature"] }
}
```

| 参数 | 怎么填 |
|---|---|
| `task` | 写清目标、背景、要改的交付面、边界和验收。最终报告格式由 supervisor 追加，不在这里重复 |
| `owned_paths` | 完整写入范围；不同 worker 不能重叠，读取不排他。`[]` 只用于不 land 的只读或研究 worker |
| `goal.objective` | worker 会创建 Codex 原生 goal。`goal.token_budget` 不传就是不限；别传 `0`、`1` 或 `null` |
| `session.id` | 同一批用同一个值。只负责分组、默认验收和审批，不会把同批 worker 的上下文互相注入 |
| `workspace.kind` | Git 代码默认 `git_worktree`；非 Git 只读用 `read_only_in_place`；联网研究用 `scratch`；明确授权才用 `in_place_write` |
| `workspace.base_ref` | worktree 从哪个提交切。要包含上一步时填上一路的 `worker/<task_id>` 或已集成分支 |
| `workspace.setup` | `links.source` 按 `cwd` 解析，也可写绝对路径。验收用了 npm、pnpm、vitest、eslint、nuxi 这类本地工具却没给 setup，会直接返回 `workspace_setup_required` |
| `sandbox.mode` | 默认 `workspace-write`。这个沙箱不能 commit，是正常边界；不要为了提交改用 `danger-full-access` |
| `sandbox.allowed_commands` | 会执行、会写入或有副作用的验证命令。只读命令有白名单；末尾 `*` 表示前缀匹配 |
| `sandbox.forbid` | 明确禁止的命令片段，优先于 allowed_commands 和 acceptance |
| `acceptance.commands` | worker 退出后由 supervisor 在 worktree 里执行，全部退出 0 才算过。自查：PowerShell `node "$env:AGENT_SUPERVISOR_ACCEPTANCE_CLI"`，POSIX `node "$AGENT_SUPERVISOR_ACCEPTANCE_CLI"`，核对 JSON；Windows 工作室 heavy.ps1 队列由宿主在退出后执行；Windows 并行 Git 工作树共用显式可写 Cargo 目标目录时同样由宿主跑完整列表，待验收不等于通过。 同目标的宿主检查在命令计时前排队。 |
| `depends_on` | 上游 task id。上游必须已结算、验收通过并 land，且本路 base 包含它 |
| `followup_of` | 接着一路已结束的 worker 干：从它的分支切新 worktree，没给的参数沿用它的 |
| `runner` | 用哪个 CLI 当 worker：`codex`（默认）或 `claude`。`claude` 没有系统沙箱：只能 `git_worktree` 或 `read_only_in_place`，shell 只放行只读命令和 `sandbox.allowed_commands` 里声明的命令，不支持 `ask_worker`。preflight 和正式派单要用同一个 runner |
| `preflight_id` | 写 worker 必填。base、workspace、sandbox、owned_paths、context 有任何变化都要重跑 preflight |

回执不回传 task 原文，带 `id`、`worktree_path`、`branch`、`owned_paths`、`status`。

| worker 形状 | 参数 | 用途 |
|---|---|---|
| Git 编辑 | 默认 workspace，非空 `owned_paths` | 改代码、跑 acceptance、等主线程 land |
| 只读验收 | `workspace.kind: "read_only_in_place"`、`sandbox.mode: "read-only"`、`owned_paths: []` | 无写入、无网络，只给结论 |
| 联网研究 | `workspace.kind: "scratch"`、`sandbox.network_access: true`、`owned_paths: []` | 可以 curl/gh，只写 scratch，永不 land |
| 非 Git 写入 | `workspace.kind: "in_place_write"`、`workspace.in_place_authorization`、acceptance | 只改明确授权的非 Git 目录 |

## 等待与状态

- `poll_workers` 不带 `cursor` 返回全表和一个 `next_cursor`，只读，不启动任何东西。
- 带上那个 `cursor` 再调，只返回这之后的变化：`transitions` 里是结束、失败或需要关注的 worker 和下一步；`quiet: true` 表示没事发生。带 cursor 的调用还会顺带做两件事：把已死的第一轮恢复一次，把可以清的 worktree 清掉。
- 长任务用宿主 `/loop 5m` 调带 cursor 的 `poll_workers`。cursor 存在状态库里，主线程重启后接着用。
- 短等用 `wait_workers`，一次最多 60 秒；`timeout_capped` 表示请求被限成短等，`still_running` 只表示预算用完。确认宿主允许长调用才传 `allow_long_wait: true`。
- `idle_seconds` 是距上一条事件的时间。`command_running: true` 时长命令可能还在跑；没有命令又长时间无事件，再用 `get_worker` 的 `include: ["events"]` 查。
- 活跃线程超过交接阈值时每个 run 提醒一次；先看状态，等当前步骤结算或明确取消后再用 `followup_of` 接续，不要因为 token 多就重复起同一个任务。
- 不要用 shell 循环 grep `data/runs/*.jsonl` 判断状态，以 supervisor 状态机为准。

## 收活顺序

1. `get_worker` 的 `include: ["result"]`：先看 `acceptance`，再看它真跑过的命令和退出码。失败时把 `checks[].output_tail` 原样带回 resume，不改验收标准。
2. `get_worker_diff`：先看文件和 hunk 索引，再按 `file` + `hunk` / `cursor` 分页读 patch。它说做了什么不算，diff 里有才算。
3. 对不上就 `ask_worker`。旁路只读，不改 worker 线程。
4. 要改就 `resume_worker`。主线前进时带 `rebase_onto: "HEAD"`。原生 goal 未明确 complete 时，续跑会省略 output schema，避免 `ActiveTurnOutputSchemaMismatch`。
5. 验收和 diff 都过了，`land_worker` 带 `commit_message`。若已手动压缩合入，核对 `match_complete` 和 `matched_head`，不要重复应用。已合入的提交如仅有字节不变的 CRLF 误报，可补记凭证，不得放宽文件范围。
手动合入后，单独调用 `land_worker`，传 `manual_integration: {head, run, evidence}`（该任务最后改动的完整目标 SHA、当前轮次、主线程审查与集成测试日志）。只核对已提交的精确净改动，可跨提交或与其他任务同批；不重放，不更改原验收。核对 `matched_head`。替代方案、放弃和 `manual_fix` 备注不算合入。

每次审查决定后用 `note_worker` 记 `review_ok`、`rework` 或 `escalated` / `fable` / `manual_fix` / `note`；worker 结束且验收通过后才能记 `review_ok`。

接续链：整条链先审各路 acceptance 和 diff，再 `land_worker` 带 `include_followup_parents: true` 和 `commit_messages`，按 root-first 落地；途中失败保留已落地部分，修复后重调。`ignore_acceptance`、`allow_outside_owned` 只对指定的那一路生效，只在用户明说时用。

`invalid_report` 不是业务失败，通常是报告 JSON 不合规。带 cursor 的 `poll_workers` 会自动让它重发一次；仍失败时，acceptance 通过且 diff 审过，可以直接 land。报告只是摘要，不是交付证据。

## 中断与恢复

| 情况 | 处理 |
|---|---|
| 主线程挂了 | worker 的独立进程会继续记录日志、状态和验收。新窗口用 `find_works` 按 session 接回 |
| worker 变 `lost` | 确实中断才 `resume_worker`；worktree、改动和线程都保留 |
| worker 变 `timed_out` | 时间预算用完被停掉，不会自动重试。先看已有改动；`run_time_limit` 可以 `resume_worker`（每轮重新计时），`total_time_limit` 只能 `followup_of` 带新 `limits` 接续 |
| worktree 落后主线 | `resume_worker` 带 `rebase_onto: "HEAD"`。仅需原作者处理自有文本冲突时用完整 SHA、`expected_run`、`return_conflict: true`，保留原验收与 `git diff --check`；草稿须重新验证 |
| worker 失败 | 先看 `failure`：`source` 是 `auth`（登录或 key，重试没用）、`provider`（上游，`retryable` 为 true 就等一会再 resume）、`runner_config`（配置或模型名）、`workspace_setup`、`model_output`、`acceptance`、`time_limit`、`worker_process`。进程非零退出时 `failure.detail` 是它 stderr 的最后一行 |
| worktree 被清掉了 | `get_worker_diff` 直接读分支，不重建目录；需要继续工作时用 `resume_worker` 恢复 |
| 目录还在但 .git 丢失 | 只能查看已提交的改动；保留原文件，先修复工作树。不要从上级仓库提交，也不要把分支 diff 当作完整的合入凭证。 |

审批、认证、权限、quota 和时间限制造成的停顿不会被自动重试。

## 落地、push 和清理

`land_worker` 只完成本地集成，不等于远端交付。

1. 主线程自己的改动要 commit 并 push。集成分支 push 后用 `verify_push` 证明 landed head 已到远端。它只验证，不替你 push。
2. worker 分支通常不 push。
3. `land_worker` 确认合入后立即释放安全且干净的 worktree，无需轮询。若被占用，服务会重试。未合入的改动默认保留 7 天，清理前先提交到 worker 分支。分支、事件、日志、证据永远保留。
4. 想知道某个 worktree 为什么还在，或想立刻清：`cleanup` 的 `action: "plan"` 看判定，`action: "apply"` 带 `plan_id` 和 `item_ids` 清 SAFE 项。

## 常见坑

- worktree 从提交创建。主工作区未提交的东西 worker 看不到，先 commit。
- `exit_code: 0` 不等于业务完成；acceptance 和 diff 才是证据。
- `owned_paths` 的冲突在派单时预留，运行时守卫拦直接写文件，land 再查完整 diff。你放行的脚本仍可能有清单外的副作用，它不是文件系统沙箱。
- worktree 只隔离工作目录。端口、数据库、临时目录仍然共享。
- 看板用 `agent-supervisor-web` 打开 `http://127.0.0.1:7877`。看板只看，不派单、不取消。
- 安装或升级后要重开会话，MCP 和 skill 才会加载新版本。
