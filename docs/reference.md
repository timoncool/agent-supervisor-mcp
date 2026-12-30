# 参考手册

[README](../README.zh-CN.md) 只讲怎么上手。每个工具的入参、守卫和验收的边界、沙箱放开了哪些目录、全部环境变量，都在这里。

## 命令行调用工具

```bash
agent-supervisor <tool> [--args '<json>' | --args-file <path>]
```

CLI 使用与 MCP 相同的工具和参数，每次调用都是加载最新代码的新进程。`--args` 直接传 JSON，`--args-file` 从指定文件读取 JSON；不传时使用空对象。工具响应的文本（JSON）原样写入 stdout，并附加换行。

退出码 `0` 表示成功，`1` 表示工具响应带 `isError`，`2` 表示未知工具（`unknown_tool`）或参数无效（`invalid_arguments`，包括 JSON 解析或参数校验失败）。这两种拒绝写到 stderr，stdout 只放工具的响应。不带参数或单独使用 `--help` 会列出工具及描述；`agent-supervisor <tool> --help` 显示该工具的描述和参数键。

第一次 Ctrl+C 让工具停下：`wait_workers` 返回 `termination_reason: "client_cancelled"`，`ask_worker` 停掉旁路 turn 并以 `stopped` 返回；其他工具把已经开始的操作做完。第二次 Ctrl+C 立即退出，退出码 `130`。SIGTERM 同样先让工具停下，7 秒内没返回就以 `143` 退出。旁路 turn 活不过 CLI 进程，所以 `ask_worker` 的 `timeout_ms` 用完时会停掉 turn（状态 `timed_out`），不像 MCP 那样留着以后再读。

## 工具

默认 15 个，另有 3 个设 `AGENT_SUPERVISOR_TOOLS=all` 才注册。参数全是 snake_case；多传或拼错的参数会被拒绝，不会被忽略。失败的调用带 MCP 的 `isError` 和一个稳定的 `error` 码。

| 工具 | 入参 | 作用 |
|---|---|---|
| `preflight_worker` | `cwd`, `probe_commands`, `acceptance`, `owned_paths`, `title`, `runner`, `model`, `reasoning_effort`, `workspace`, `sandbox`, `context`, `limits` | 带 `probe_commands`：用和目标 worker 相同的 workspace、sandbox、守卫起一个短 probe，返回它的 id。只带 `acceptance`：立刻在 `cwd` 里跑这些验收命令并返回结果，不建 worker |
| `create_worker` | `task`, `cwd`, **`owned_paths`**, **`goal`**, `title`, `followup_of`, `depends_on`, `preflight_id`, `runner`, `model`, `reasoning_effort`, `session`, `workspace`, `sandbox`, `context`, `acceptance`, `limits` | 派一路。带 `followup_of` 时从那路的分支接着干，没给的参数沿用它的，此时 `cwd`、`owned_paths`、`goal` 可省。`runner` 选 CLI：`codex`（默认）或 `claude`，各自能力见 [runner.md](runner.md) |
| `resume_worker` | `task_id`, `prompt`, `expected_run`, `rebase_onto`, `return_conflict`, `context_files`, `acceptance` | 同会话继续。默认变基冲突则中止。`return_conflict: true` 需指定轮次和完整目标 SHA，不可替换验收。仅限干净工作树上已提交的自有普通文件修改，原验收必须含 `git diff --check`。旧提交保留备份，冲突标记只出现在原作者工作树的未暂存草稿，必须重新检查，不能直接合并。 |
| `cancel_worker` | `task_id` | 终止 worker 或它正在跑的验收。worktree 和已有改动保留 |
| `poll_workers` | `cursor`, `status`, `limit` | 不带 `cursor`：全部 worker 的状态表（封顶 7000 字节）加一个 `next_cursor`，只读。带 `cursor`：只返回这之后的变化，并顺带恢复一次已死的第一轮、清掉可清的 worktree |
| `wait_workers` | `task_ids`, `mode`, `timeout_ms`, `allow_long_wait`, `emit_progress`, `compact`, `include_events`, `event_limit`, `poll_ms` | 等到结算，单次最多 60 秒。返回 `timeout_capped` 和 `termination_reason` |
| `get_worker` | `task_id`, `include`, `max_chars`, `event_limit`, `event_kinds`, `result_limit`, `include_files` | 读一个 worker。`include` 可选 `status` / `result` / `goal` / `events` / `evidence` / `context` / `preflight` / `prompt`；不给就是一段话摘要，给一项返回那一项，给多项按项分组 |
| `get_worker_diff` | `task_id`, `file`, `hunk`, `page_size`, `cursor`, `max_chars`, `paths` | worker 实际改了什么。默认文件索引和 hunk 数，按 `file` + `hunk` / `cursor` 分页读 patch |
| `ask_worker` | `task_id`, `question`, `timeout_ms`, `max_chars`, `fresh`, `end` | 旁路问一句。线程 fork 成只读会话，没网络、没 MCP 工具，worker 本身不动 |
| `land_worker` | `task_id`, `manual_integration`, `commit_message`, `onto`, `include_followup_parents`, `commit_messages`, `ignore_acceptance`, `allow_outside_owned` | 把 worker 的提交 cherry-pick 到派单目录的当前分支。`commit_message` 先替它把未提交改动提交成一笔。若验收通过后目标分支已超前于验收所用的基点，直接落地会返回 `acceptance_stale`；用 `resume_worker` 带 `rebase_onto: "HEAD"` 重新验收，或用 `ignore_acceptance` 跳过检查 若多个待落地提交已经压缩为一笔，不重复应用。仅当主线上最近触及这些路径的提交完整匹配净改动（路径、模式、前后 blob ID）且当前文件状态一致时才认可；`matched_head` 指向该提交，而非之后无关的 HEAD。若 worker HEAD 已是目标分支的祖先，且仅因 LF 规则而显示变更的 CRLF 文件原始字节一致，可只补记落地凭证；不允许借此合入越界改动。 手动合入后，单独调用 `land_worker`，传 `manual_integration: {head, run, evidence}`（该任务最后改动的完整目标 SHA、当前轮次、主线程审查与集成测试日志）。只核对已提交的精确净改动，可跨提交或与其他任务同批；不重放，不更改原验收。核对 `matched_head`。替代方案、放弃和 `manual_fix` 备注不算合入。 目标分支首次父链上最后修改这些文件的提交必须是 head，严格核对路径、模式、删除项及 blob。工作区不干净、轮次不符、改动不全或后来文件又改过都会拒绝。不能与代提交、豁免或链式合入同时使用。重复调用不会重复记账，检查 `lifecycle_recorded`。原验收失败仍阻止依赖。统计中 `manual_landings` 是 `landed` 的子集。 |
| `verify_push` | `task_id`, `remote`, `branch` | fetch 远端分支并证明合入的提交已可达。只验证，不 push |
| `cleanup` | `action`, `task_ids`, `project_root`, `plan_id`, `item_ids`, `limit` | `plan`：每个 worktree 的判定和原因；`apply`：立刻清掉选中的 SAFE 项；`history`：清理记录 |
| `find_works` | `session_id`, `query`, `limit` | 一个 session 的全部 worker，或在标题、目标、prompt、最后消息里找子串 |
| `describe_session` | `session_id`, `title`, `note`, `objective`, `default_acceptance`, `approval_state`, `expected_revision` | 给一批活记标题、目标、默认验收和审批状态 |
| `note_worker` | `task_id`, `kind`, `text`, `acceptance_waived` | 把主线程的 `review_ok`、`rework`、`escalated` / `fable`、`manual_fix` 或 `note` 记为带 worker `run` 的 `lead.<kind>` 事件；worker 或其验收还在跑时，`review_ok` 返回 `worker_not_settled`；验收没通过且未用 `acceptance_waived` 提供 10–500 字符的豁免理由时，返回 `acceptance_not_passed` |
| `facts`（按需） | `action`, `task_id`, `fact_id`, `query`, `limit`, `cursor`, `scope`, `watched_paths`, `expires_at`, `reason` | `search` / `get` 查已验证的事实；`promote` 把候选升为已验证；`revoke` 撤销 |
| `review`（按需） | `action`, `task_id`, `verifier_task_id`, `title`, `verdict`, `reason`, `resolution` | `start` 起一个只读、断网的 verifier；`record` / `resolve` / `get` 记结论、记收口、查记录 |
| `get_artifact`（按需） | `artifact_id`, `max_chars` | 读一份留存的证据 |

- `model`：使用 Codex runner 时，`<provider>/<model>` 选择 worker 的 Codex 配置中 `model_providers` 下的对应条目。若 `<CODEX_HOME>/catalogs/<provider>.json` 存在，runner 只在使用该 provider 时将它作为 `model_catalog_json` 传入。
- `reasoning_effort`：可选 `minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。Claude runner 会将 `minimal` 转为 `low` 传入。

分组参数：

| 组 | 字段 |
|---|---|
| `workspace` | `kind`（`git_worktree` 默认 / `read_only_in_place` / `scratch` / `in_place_write`）、`base_ref`、`setup`（`links`、`submodules`、`commands`）、`in_place_authorization`、`skip_git_repo_check`、`external_outputs` |
| `sandbox` | `mode`（`workspace-write` 默认 / `read-only` / `danger-full-access`）、`network_access`、`writable_roots`、`allowed_commands`、`forbid` |
| `context` | `files`（`[{path, sha256?}]`，最多 20 份）、`contracts` |
| `acceptance` | `commands`（字符串，或字符串与 `{command, report_path, baseline}` 的列表）、`timeout_ms` |
| `limits` | `max_run_ms`、`max_total_ms` |
| `session` | `id`、`title`、`note` |
| `goal` | `objective`、`token_budget` |

不带 `followup_of` 时 `cwd`、`owned_paths`、`goal.objective` 必填。写 worker 还必须通过 preflight：先用同一套参数跑带 `probe_commands` 的 `preflight_worker`，通过后把它的 id 填进 `preflight_id`。`owned_paths` 的写冲突在派单时预留，运行时 guard 会查直接写入，land 会再查完整 diff。

`acceptance` 在 Bash 中启用 `errexit` 和 `pipefail`：未处理的失败会停止检查，`npm test | tail` 中的测试失败也会保留。worker 自查在 PowerShell 运行 `node "$env:AGENT_SUPERVISOR_ACCEPTANCE_CLI"`，在 POSIX shell 运行 `node "$AGENT_SUPERVISOR_ACCEPTANCE_CLI"`。必须核对实际 JSON 结果，不能只看退出码。Windows 上用 studio-iteration-scripts/heavy.ps1 排队的契约仅由宿主在 worker 退出后执行。自查工具只读 supervisor 状态库中的验收契约，不需要写数据目录；不要手抄到 zsh，变量拆词等交互壳差异不会污染证据。写 worker 不能只用 `test -s`、`test -f` 或 `[ -e ]` 这类文件存在性命令交付；要加真实 test、endpoint probe 或结构化执行证据。识别到的 test runner 输出 `no tests to run` / `[no test files]` 时，即使退出码是 0 也判失败。预期失败用 `if` 或 `||` 显式处理；超时始终判失败，即使命令收到终止信号后退出 0。Windows 需要 Git for Windows 的 Bash；找不到会报错。显示的输出会裁剪，退出码不会因此改变。 Windows 会话开启 allow-overlap 时，若 Git 工作树把 Cargo 的绝对 `--target-dir` 声明为可写根目录，首次运行和恢复均由宿主在 worker 退出后执行完整验收列表，不让 worker 重复排队。待验收不等于通过。 宿主验收与集成复验在命令计时前按共享目标目录排队。连续命令共用一轮；取消、失败或换目标即释放。失效票据会过期，构建仍由 Cargo 自身加锁。

`package.json` 仓库里，如果 `acceptance` 使用 `npm`、`pnpm`、`vitest`、`vue-tsc`、`eslint`、`nuxi` 等本地 JavaScript 工具，而派单没有 `workspace.setup`，会直接拒绝为 `workspace_setup_required`。这条是 runtime 硬门禁，不再靠模型记得手工链接依赖。

前端 worktree 的标准配置：

```json
{
  "workspace.setup": {
    "links": [{ "path": "node_modules", "source": "node_modules" }],
    "submodules": true,
    "commands": ["npx nuxi prepare"]
  }
}
```

同一份配置要同时传给 `preflight_worker` 和目标 `create_worker`，否则 runtime contract 不匹配。

`workspace.setup.links.source` 按派单的 `cwd` 解析，也可以直接写绝对路径；`path` 始终是 worktree 内的相对目标。源目录必须先存在。

带 `followup_of` 的 `create_worker` 在父任务未 land 时继承其 `worker/<parent>` 分支的当前提交，父任务已 land 则从当前集成分支 HEAD 开始；显式 `workspace.base_ref` 优先。父 worktree 里没提交的改动仍只属于父任务，父 checkpoint 丢失时返回 `followup_checkpoint_missing`。需要整条接续链落地时调用 `land_worker({include_followup_parents: true})`，主线程先审各路 acceptance 和 diff，工具再按 root-first 落地；途中失败保留此前已落地的结果，修复后可重复调用。

worker 和 run host 都已退出时，当前 run 的 durable `turn.completed` 可以恢复 `completed` 和退出结算，独立保留 acceptance 的通过、失败或中断状态。缺失验收结果标记为 interrupted，仍需重新验收后才能 land；恢复不会删除 worktree 或自动重跑 worker。

链式 landing 会跳过已证明在目标分支上的提交和零改动祖先；`ignore_acceptance` / `allow_outside_owned` 只作用于指定的 leaf，不自动扩大到祖先。

普通 worker 启动时会关闭它继承到的 `agent-supervisor` MCP，不能再派 worker、resume、cancel 或改编排状态；主线程是唯一编排者。其他业务 MCP 不受影响；旁问 fork 仍关闭全部 MCP，因为它只允许只读回答。

`session.id` 只负责批次、默认门禁和审批，不再把同批 worker 的标题、汇报或 session objective 自动塞进新 worker。worker 只收到内部编译的 context capsule：L0 只标明 branch 与 acceptance 来源（不塞命令正文）、自身身份/任务、显式依赖的最小交付摘要和路径/SHA 命中的 verified facts；raw event、完整 diff、历史报告、candidate facts 都只可按需读取。repo fact 只有两个 checkout 的 canonical `origin`、repo-relative watched path 和 base SHA 同时匹配时才跨 checkout 可见；无可识别 origin 就保持 work-scoped。事实的 base SHA 不再覆盖、watched path 发生 Git diff、context 输入内容 hash 或非 Git in-place manifest 漂移时会自动追加 `expired` 版本并从 capsule 排除。主线程只看 `get_worker`，需要证据时再显式 `facts` / `get_worker` / `get_worker_diff`。

worker 的最终 JSON 报告会先记录为该 run 的 `candidate` fact，不能跨 work 自动注入；supervisor acceptance 通过后才生成当前 work 的 `verified` outcome，并带 report/acceptance event 来源、base SHA 与 watched paths。schema-free resume 的纯文本报告只保留为 candidate，不把合成的空数组当作已验证事实。push proof 另存为 retained artifact，verified fact 可回指该 artifact。验收失败、未配置验收或 worker 自报完成都不会升级成共享真相。

交付状态分开：acceptance 通过只是 `verified`，`land_worker` 只是 `landed`，仍不代表远端有这笔提交。需要显式 `verify_push` fetch 并校验 `landed_head` 已在目标 remote branch 上，才是 `push_verified`；该工具绝不代替用户执行 push 或部署。清理不依赖它：合入就够了。

worker 进程和 supervisor 验收子进程都包含当前 `AGENT_SUPERVISOR_TASK_ID`、`AGENT_SUPERVISOR_BASE_COMMIT` 和 `AGENT_SUPERVISOR_RUN`；分别是当前任务、运行基线和次数，rebase/resume 后两边一起更新。

结构化验收项用 `{command, report_path, baseline}`。baseline 包含 `identity.base_commit`、`failures`（test_id/kind/signature）和 `required`；报告包含 complete、identity、failures、executed、skipped，以及本次 `AGENT_SUPERVISOR_CHECK_ID`。必跑用例缺失/跳过、旧报告、失败名单变化都拒绝通过，原始退出码保留。report_path 必须在工作目录内；测试报告可能写文件，要用忽略的临时目录，避免把报告合入。

落地前按真实 diff 核对 owned_paths，越界拒绝且不提交草稿；只有用户明确授权时才用 allow_outside_owned。

worker 的 acceptance 在代提交之前执行，应检查功能和测试；`test -z "$(git status --porcelain)"`、提交数量和提交信息检查由主线程放到 land 后执行。验收失败先核对当前 run 的具体失败项，不能仅因报告更新、外部测试通过或主线程补过提交就视旧失败为已解决；契约冲突交规划/集成负责人修订并重新验收，不手工 cherry-pick 绕过。

同 session 的 `default_acceptance` 自动加到每路本地检查前；resume 会取最新策略。`describe_session` 返回 policy_revision，改目标/门禁可传 expected_revision 防旧窗口覆盖；waiting_user 拒绝派单与恢复，approved 后再继续。回执host_goal_sync包含按当前策略生成的/goal命令；宿主已有原生goal时用/goal替换条件，支持ProposeGoal时可提议同一条件并走宿主批准。条件要求读取最新session revision及批准范围；MCP不会偷偷修改或禁用宿主Stop hook。

wait 默认预算60秒、默认compact，过长请求也限制为60秒，返回 `requested_timeout_ms` / `timeout_ms` / `timeout_capped`。确认客户端允许长调用后可显式 `allow_long_wait: true`；`emit_progress` 只在请求且客户端传 progress token 时通知，不能延长宿主的硬超时。已有后台 wait 就接回它，不重复开长 wait；长期监控用宿主定时调用 `poll_workers`。

每路临时注入随包PreToolUse守卫：apply_patch核对全部目标路径（含rename和symlink），forbid拒绝红线；安全只读检查（rg/cat/sed无-i/git只读/jq无-i/find无-exec或-delete）默认允许且不占其他 worker 的写路径，写入/执行/有副作用的 Shell 命令必须显式声明。声明的验证脚本以派单者权限执行，可有副作用，不能当作任意程序的文件沙箱。guard策略随resume/followup继承，不写全局hooks。空跑write run按本轮输出前后内容和命令判断，no_work进入needs_attention；只读任务不因没改文件判空跑。

守卫同时拦截 `create_goal` 的预算：派单未传 `goal.token_budget` 时，worker 省略 `token_budget` 或传 `null`（Codex 把 `null` 存成不限预算）；模型自行填写 `0`、`1` 或其他数字会被拒绝。显式传预算时只允许逐值一致，缺失或改动都拒绝。原生 goal 仍用于完成状态与 token 用量统计。

没有独立 `apply_patch` 工具的模型（实测 Codex 0.162 + DeepSeek/cc-switch）把补丁当 shell 命令发过来：`apply_patch <<'EOF' ... EOF`。守卫认这个形状，用同一套 owned_paths 规则判每个目标路径，所以这种模型也能改文件；未加引号的 heredoc、后面还接 `&&`/`;` 的都拒绝。

`sandbox.allowed_commands` 里以 `*` 结尾的条目是前缀匹配（如 `go test ./internal/*` 覆盖 `go test ./internal/service -run TestX`），只对没有 shell 元字符的单条命令生效。编辑器 worker 的只读白名单覆盖 grep/sed（无 `-i`）/find（无 `-exec`/`-delete`）/jq（无 `-i`）/awk、git 只读子命令和 `cmd | head|tail|wc|sort|uniq` 纯读管道；`tee`、重定向、`env` 仍拒。守卫不是文件沙箱，漏网的写入只会落在 worker 自己的 worktree，land 会拒。

守卫按 worker 形状放权：`git_worktree` 编辑 worker 只放声明过的命令和简单读取；`read_only_in_place` 无写入无网络；`scratch` 的联网草稿只能写在 `SUPERVISOR_HOME/scratch/<taskId>`；`in_place_write` 必须有显式授权、owned_paths 与 acceptance，并保存前后 manifest。非 Git `workspace-write` 没写 `workspace.kind` 会拒绝，绝不默认写用户目录。

带 cursor 的 poll_workers 在状态协调后，对已结束的第1轮lost/no_work/invalid_report原子resume一次（invalid_report只要求重发裸JSON，不重做活）。如果当前 run 已经持久化 `turn.completed`，只是 run host 没落 exit code，supervisor 会从 durable event 恢复为 completed 并保留 report/attention 证据，不再误标 lost。两轮同 fingerprint 的无输出/无命令会升级为 `two_stall` 和 `needs_attention`，不再自动重试；审批、认证、权限和quota等待也不重试，返回recoveries记录。worker最终输出要求JSON result/verification/not_done；解析只做安全修复：字符串字段归一成 string[]，以及唯一缺少的 `]`/`}`，伪造字段仍拒绝。报告只是摘要；invalid_report 保持 `completed` 生命周期和 attention，不否定同 run acceptance 和真实 diff，显式 land 仍可用；旧历史标legacy_text。

context用绝对文件路径与可选sha256声明材料，最多20份、与contracts合计6000字；文件不超过5 MB。首次派单记录实际哈希，resume校验原材料未变，需要新材料时显式传context。首次运行时，这些文件的内容会整份放进 worker 的 prompt，位于任务之前，合计不超过 120,000 字符；放不下或读不了的文件只在 prompt 里列出路径，由 worker 自己读。普通 resume 不再重复放入；resume 时传了新的 context，新内容会再放一次。handoff最多1800字/16行，截断明确标记；完整约束和引用单独保留，材料不授予写权限。

确需共享写入时声明workspace.external_outputs:[{path,sha256?}]并配置acceptance。目标必须是绝对文件路径、每份≤1 MB；记录本轮前后哈希和有界内容，result/diff标shared_file_already_written_not_cherry_pick，不能通过land合入外部文件。外部目标参与归属冲突与hook；验证脚本的共享副作用由派单者负责。

workspace-write默认sandbox.network_access:false；需要ssh/联网验证显式true，随resume/followup继承，不以danger-full-access代替。limits.max_run_ms限制单轮、limits.max_total_ms限制从派单开始的总时长；超限中止worker并保留needs_attention/partial work，不自动重试。wait预算不改变这些quota。

沙箱除工作区和临时目录外，自动放开 OS cache 目录（macOS `~/Library/Caches`、Linux `~/.cache`、Windows `%LOCALAPPDATA%`）、home 下已存在的工具链缓存目录（`.cargo`/`.npm`/`.yarn`/`.pnpm-store`/`.bun`/`.m2`/`.gradle`/`.nuget`/`.ivy2`/`.bundle`/`.composer`/`.pub-cache`/`.mix`/`.hex`/`.stack`/`.cpanm`/`.deno`/`.conda`、`go/pkg`）。Go build cache（平台默认 `go-build` 或显式 `GOCACHE`）单独 realpath 并放行真实目录，因此 symlink 指向外置盘时也可在 worker sandbox 使用；**凭据目录一律不自动放开**（`.ssh`/`.gnupg`/`.config`/`.aws`/`.docker`/`.kube`/`.netrc`/`.git-credentials`/`~/Library/Keychains`）：ssh 连服务器要写 known_hosts、kubectl、推私有镜像、签名提交这类需求，派单时显式传 `sandbox.writable_roots`，只在这一路生效。`SUPERVISOR_NO_AUTO_CACHE_ROOTS=1` 关掉全部自动缓存根，显式声明的照常生效。Codex 拒绝带软链的可写根，所以自动 cache 和 `sandbox.writable_roots` 都先按 realpath 解析；解析不出无软链路径的根直接不传。其他 cache 放在别处（`~/.m2`、`~/.gradle`、vendor 镜像）就传 `sandbox.writable_roots:[绝对路径]`，要求是已存在目录、最多 20 个、只对 workspace-write 生效、随 resume/followup 继承；只读复用就不用传。

运行前核验Codex CLI是否具备hooks/output-schema（要求0.162+）；能力不足返回start_failed，wait可正常结算。get_worker.native_goal_read区分missing_goal、missing_database、locked和read_error，不能把读取失败当没建goal。原生budget/usage限制也进入needs_attention。

owned_paths 预留和任务入库在同一事务内，跨MCP并发派单/恢复不能抢同一输出；验收或退出尚未结算时仍保留归属。Git工作区隔离创建失败明确报错，不退回主目录执行；非 Git `scratch` 也不落回原目录。

`land_worker` 记录合入且确认目标分支可达后，立即释放该 worker 已登记且干净的 worktree，无需轮询或推送。占用或不安全时查看 `cleanup.reason`，MCP 服务启动及运行中会重试。旧任务未记录根目录时，可用 `SUPERVISOR_MANAGED_WORKTREES_DIRS` 指定可信绝对路径（分隔符同 PATH）。带 `cursor` 的 `poll_workers` 另每 10 分钟最多扫一次，在 `cleaned` 列出清理结果。判定规则：

| 情况 | 判定 |
|---|---|
| worker 或验收还在跑，或有活跃 worker 依赖它 | BLOCKED |
| 已合入且提交仍在目标分支上，工作区干净 | SAFE |
| 结束了但没有任何改动（失败、取消、超时、空跑） | SAFE |
| 有未合入的提交或未提交的改动 | 保留期内 REVIEW，到期后 SAFE |
| 路径、分支或 Git 注册对不上 | REVIEW，不自动处理 |

保留期默认 7 天，从 worker 结束算起，用 `AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS` 改。到期删除前，未提交的改动会先存成一笔提交放到 `worker/<id>` 分支上。已核实的 setup 链接及未变的忽略产物可清理；未知忽略文件或目录内的 artifact 会阻止删除。分支、task、事件、JSONL、artifact 永远保留。

清理后 `get_worker_diff` 直接读分支，重复合入只核对凭证，不重建目录。`resume_worker`、`ask_worker` 和合入未完成的工作仍可从分支恢复并重做 `workspace.setup`。

如果目录仍在但丢失了 `.git`，只能从保留的检查点或工作分支查看已提交的改动，不能据此判断工作树干净。恢复、旁路提问和新的合入会拒绝使用该目录，不覆盖现有文件，也不使用上级仓库。请先保留本地改动并修复工作树。

手动入口：`cleanup` 看判定和原因，`cleanup` 立刻清 SAFE 项；命令行是 `agent-supervisor-cleanup --dry-run` 和 `agent-supervisor-cleanup --apply --plan <plan_id> --item <item_id>`。`AGENT_SUPERVISOR_NO_AUTO_CLEANUP=1` 关掉自动清理，只留手动。研究型 worker 的 scratch 目录按同一个保留期清。

## 看板里有什么

外部重试后，等待时间从队列交接和当前轮验收通过两者中较晚的时间算起。旧轮次不会重置计时。手动集成的提交号是负责人备注，不是合入凭据。只剩一份待派任务时提示补充，不自动启动新任务。

| 位置 | 内容 |
|---|---|
| 左栏 | 每个 session 一行：标题、worker 数、几路在跑、最近活动。左下角是版本和更新提示 |
| session 页 | 统计（总数 / 运行中 / 完成 / 失败 / 丢失），有 worker 在跑时列每路正在执行的命令 |
| worker 台账 | 一行一路：状态、标题、正在跑的命令或最后一句汇报、耗时、改了几个文件、跑了几条命令 |
| worker 抽屉 | 七个 tab：概览、汇报、改动、命令、事件、任务书、旁问 |
| 旁问 | 对这路 worker 提问，就是 Codex 的 `/btw`：从它的线程 fork 出只读旁路会话来答，不碰它正在跑的活。多轮、可中断、换标签页回来自动接上 |

浅色深色跟系统走，没有外网资源。

长门禁脚本可以主动上报阶段：

```bash
node "$AGENT_SUPERVISOR_STAGE_CLI" "gate:s3" --detail "integration queue"
```

`current_stage` 会出现在 status / overview / wait，终态保留为 `last_stage`；不要放 token、密码或 DSN。

## 状态机

| `status` | 含义 |
|---|---|
| `queued` | 已派单，未启动 |
| `running` | 运行中。`phase`：`starting → thinking → command → editing → reporting` |
| `completed` | 成功 |
| `failed` | 非零退出码、`turn.failed`、spawn 失败。`failure.source` / `failure.code` / `failure.retryable` 给出原因；进程非零退出时按 stderr 归到 `auth`、`provider`、`runner_config` 或 `worker_process`，`failure.detail` 是 stderr 最后一行 |
| `cancelled` | 被 `cancel_worker` 中断 |
| `lost` | worker 被外部信号杀掉、运行进程失踪、或者行写了但进程从没起来。`resume_worker` 接回 |
| `timed_out` | `limits.max_run_ms` 或 `limits.max_total_ms` 用完，supervisor 主动停掉。不会自动重试。单轮超时可以 `resume_worker`（每轮重新计时）；总预算用完只能用 `create_worker` 的 `followup_of` 带新 `limits` 接续 |

终态分两步落盘：`turn.completed` 先把 status 置成 completed，进程退出后才写 `exit_code`；`wait_workers` 等到 `exit_code` 落了才返回。Windows 没有信号，外部 kill 只报 `failed` 加退出码。Codex 原生 goal 的 `paused` / `blocked` 算 `running` 并进 `needs_attention`，`usageLimited` / `budgetLimited` 算 `failed`。

## 状态存储

默认在 `~/.agent-supervisor`（从 codex-supervisor-mcp 升上来、已有 `~/.codex-supervisor` 的机器继续用旧目录）：

| 文件 | 内容 |
|---|---|
| `data/supervisor.sqlite` | `tasks`（一行一个 work）、`task_events`、`sessions`、`side_sessions` / `side_turns`（旁问） |
| `data/crash.log` | MCP 进程、run host、看板的未捕获异常，一行一条 JSON。工具突然全部 `Connection closed` 时先看这里 |
| `data/runs/<taskId>.jsonl` | Codex `--json` 的原始输出。超过 2KB 的事件（主要是命令输出）全文只在这里，`task_events` 里是截断摘要；`get_worker` 读 `events` 不带 `max_chars` 时从这里取回全文，文件没了就返回摘要并标 `supervisor_clipped.missing` |
| `worktrees/<taskId>/` | 该 worker 的 Git worktree |

`changed_files` 按 worktree 的真实 diff 算，worker 用 shell 改的、自己 commit 过的都能看到。中文文件名原样返回。老版本的库第一次打开自动迁移。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `SUPERVISOR_HOME` | `~/.agent-supervisor` | 状态根目录。MCP 和看板要指同一个 |
| `CODEX_HOME` | `~/.codex` | 只读，读 Codex 原生的 `goals_1.sqlite` 和 MCP 配置 |
| `CODEX_BIN` | `codex` | Codex CLI 路径。Windows 上 `.cmd` shim 自动绕开 |
| `CLAUDE_BIN` | `claude` | Claude Code 路径，`runner: "claude"` 的 worker 用 |
| `AGENT_SUPERVISOR_RUNNER_<NAME>` | 无 | 指向一个 runner 文件，`runner: "<name>"` 时加载。写法见 [runner.md](runner.md) |
| `AGENT_SUPERVISOR_ALLOW_RUNNER_PACKAGES` | 未设 | 设为 `1` 后，未指定 runner 文件时可加载 npm 包 `agent-supervisor-runner-<name>` |
| `GIT_BIN` | `git` | Git 路径 |
| `SUPERVISOR_WEB_PORT` / `SUPERVISOR_WEB_HOST` | `7877` / `127.0.0.1` | 看板监听地址 |
| `AGENT_SUPERVISOR_HANDOFF_TOKEN_THRESHOLD` | `300000` | native goal 累计 token 达到该值时 status/overview 标记 `handoff_recommended`；设 `0` 关闭 |
| `AGENT_SUPERVISOR_NO_AUTO_CLEANUP` | 未设 | `1` 关闭 worktree 自动清理，只能手动 `cleanup` |
| `AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS` | `7` | 未合入的活结束后保留几天再清；`0` 表示不保留 |

GUI 客户端（Claude Desktop、Cursor、Windsurf）不在本安装器的自动注册目标中，自己把这段加进它的 MCP 配置文件，`PATH` 里常常没有 `codex`，显式给 `CODEX_BIN`：

```json
{
  "mcpServers": {
    "agent-supervisor": {
      "command": "npx",
      "args": ["-y", "agent-supervisor-mcp"],
      "env": { "CODEX_BIN": "/usr/local/bin/codex" }
    }
  }
}
```

## 更新此 Windows 分支

先检查本地更改，再更新 Git 工作区，重新构建看板并重启客户端。本分支不会自动安装 npm 更新，不在安装后自动注册，也不在启动时同步技能。设置 SUPERVISOR_WORKTREES_DIR 可单独指定工作树目录。参见 [studio-wave.md](studio-wave.md)。

## Windows

在 `queues/<session>.json.cargo-cache` 中设置 `privateLibTarget: true`，通过已验证且有足够空间的独占 `buildLanes` 目录直接执行受支持的离线锁定 Cargo 或 nextest 库测试。后续步骤依赖共享产物时请勿开启。原命令保留在 `command`；`cargo_executed_command`、`cargo_private_target`、`cargo_lane` 记录实际执行。筛选条件和退出码不变。其他命令仍使用原目录。

同一会话策略中的 `rejectBlockedDelivery: true` 仅在执行者明确报告受阻、变更列表为空且 Git 树与基线相同时提前拒绝构建。`blocked_no_changes` 是失败，不算测试通过。后续任务、无输出路径的验证及必需的评审仍走原流程。

Git Bash 会保留无参数 `cmd /c` 调用中的 Windows 绝对批处理路径。自动合入返回前释放工作树，清理服务可在合入 30 秒后回收已验证分支，请保留提交记录。

- npm 装的 CLI 是 `codex.cmd`，Node 拒绝直接 spawn 它。这里绕到 `node_modules/@openai/codex/bin/codex.js` 用 `node` 起，不用 `shell: true`，那样取消时只杀得掉 shell。
- 跨进程取消用 `taskkill /PID <pid> /T /F` 杀整棵树，先确认那个 pid 跑的是 codex。
- 除 `PATH` 外还探 `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm`、`%LOCALAPPDATA%\Volta\bin`、`%ProgramFiles%\nodejs`。


### Codex System

配置 SUPERVISOR_HOME/model-policy.json 后，preflight_worker 和 create_worker 支持 worker_profile（standard、complex、mechanical、economy）。显式模型和推理级别优先。无法解析的审查结果不能通过。

可选 SUPERVISOR_HOME/session-limits.json：`{"version":1,"maxReturns":{"demo":10}}` 允许 demo 会话中每个任务最多返工十次，不含首次运行。不影响其他会话。遇到 session_returns_exhausted 时由主线程检查结果，停止自动重试。

[滚动队列与模型配置](../examples/rolling-queue/README.md) · 看板区分执行完成、测试、评审和合入。环境探测只校验并固定文件哈希，不重复发送源码正文。
