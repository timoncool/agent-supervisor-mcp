<div align="center">

<img src="docs/logo.svg" alt="" width="88" height="88" />

# Agent Supervisor MCP

*One lead. Parallel workers. A review before each merge.*

**Give Codex or Claude Code several independent tasks. Each worker edits a separate Git worktree. See who is coding, which tests are running and what has reached Git.**

[Autonomous queue: diagnose stalls, tune concurrency and batch Cargo checks](docs/cargo-throughput.md). With a complete registered contract and an authorized local target, the owner handles dispatch, review, repair and verified local landing without a chat driving each step.

[![Quick start](https://img.shields.io/badge/Quick_start-Codex_·_Claude_Code-7c3aed?style=for-the-badge)](#quick-start)
[![Queue examples](https://img.shields.io/badge/Examples-Rolling_queue-0078D6?style=for-the-badge)](examples/rolling-queue/README.md)
[![Support](https://img.shields.io/badge/Support-Donate-ff69b4?style=for-the-badge)](#support-the-author)

[![License](https://img.shields.io/github/license/timoncool/agent-supervisor-mcp?style=flat-square)](LICENSE)
[![Stars](https://img.shields.io/github/stars/timoncool/agent-supervisor-mcp?style=flat-square)](https://github.com/timoncool/agent-supervisor-mcp/stargazers)
[![Last commit](https://img.shields.io/github/last-commit/timoncool/agent-supervisor-mcp?style=flat-square)](https://github.com/timoncool/agent-supervisor-mcp/commits/main/)
[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square)](package.json)
[![Upstream](https://img.shields.io/badge/fork_of-zriyox-6366f1?style=flat-square)](https://github.com/zriyox/agent-supervisor-mcp)

**English** · [Русский](README.ru.md) · [中文](README.zh-CN.md)

![Supervisor session board](docs/screenshots/board-en-a0dc3abc.png)

*Screenshots show the current interface with demo tasks and illustrative usage, not a benchmark.*

</div>

[Quick start](#quick-start) · [Fork vs upstream](#fork-vs-upstream) · [First batch](#first-batch) · [Profiles](#profiles-and-limits) · [Tools](#tools) · [Troubleshooting](#troubleshooting)

## Quick start

Install from this repository. **The npm registry package is the original project.** You need Git, Node.js 22.13+ and an authenticated Codex CLI for Codex workers.

```bash
git clone https://github.com/timoncool/agent-supervisor-mcp.git
cd agent-supervisor-mcp
npm ci
npm --prefix web ci
npm run web:build
node src/interface/bin/setup.js --target codex --dry-run
node src/interface/bin/setup.js --target codex
npm run web
```

For Claude Code, replace `codex` in both setup commands with `claude`. To register only MCP without installing the skill, add `--mcp-only`. Restart the client. Leave the board running and open [localhost:7877](http://127.0.0.1:7877/). An empty board is normal before the first task.

<details>
<summary>Other MCP clients, global CLI and updates</summary>

For a client that accepts JSON, use the absolute path to your checkout:

```json
{
  "mcpServers": {
    "agent-supervisor": {
      "command": "node",
      "args": ["C:/tools/agent-supervisor-mcp/src/mcp-server.js"]
    }
  }
}
```

Optional: `npm install -g .` from the checkout exposes `agent-supervisor` and `agent-supervisor-web`. To update, run `git pull --ff-only`, repeat both `npm ci` commands and the web build, then restart the client and board.

</details>

## Fork vs upstream

Compared with [zriyox 2.1.1](https://github.com/zriyox/agent-supervisor-mcp/tree/a2482943cf4301b8087b4cec88d15c77c73ce28c). Both versions include worktrees, path ownership, acceptance tests, the CLI, `note_worker` and checks against stale results.

| Area | Upstream 2.1.1 | This fork |
|---|---|---|
| Board | Worker sessions and events | English, Russian and Chinese. Session queues distinguish coding, tests, review, waiting for the lead and landed changes. |
| Queue handoff | Worker history | The lead sees a refill hint at the last spare brief. After a retry, the wait clock respects the latest successful check; manual notes never count as merges. |
| Context | Both probe and worker can receive source bodies | The environment probe keeps hashes and constraints. The worker gets the files within the inline budget. |
| Model choice | Per-call model and effort | Optional named profiles shared by probe and worker. Explicit choices take priority. |
| Rework | Resume an existing task | Optional per-session ceiling on returns per task, preserved across rebases. |
| Windows | Shell-oriented examples | PowerShell-aware commands and handling for standalone Codex launched from a desktop client. |
| Acceptance | Sequential commands | Opt-in overlap for recognized, matching UI and Rust suites. Unrecognized commands stay sequential. On Windows, overlapping worktrees leave shared Cargo acceptance to the host instead of running it twice. Hosts take turns per shared target before the command timeout starts. |
| Storage | Worktrees under Supervisor home | Put worktrees on a separate disk without moving the database. |
| Updates | npm update logic and skill sync at startup | Explicit setup and Git updates. Starting MCP does not overwrite your skill. |

The **Summary** view shows first-pass results, rework, tokens and estimated credits by model and day. It does not measure your remaining subscription quota.

![Work and usage summary](docs/screenshots/summary-en-1a33070a.png)

## First batch

Try this in a repository with an existing test suite:

> Use Agent Supervisor. Split the task into up to three independent changes with disjoint files. Prepare the briefs and exact test commands before dispatch. As each worker finishes, check the actual commands, test changes and full diff. Return defects to the same worker. Integrate accepted work locally and run the combined scenario. Do not push.

1. The lead checks the base, supplies `owned_paths`, context, acceptance commands and a success criterion. Run `preflight_worker` before `create_worker`.
2. Follow `wait_workers` or `poll_workers`. A completed worker can still have tests in progress. Match the acceptance run to the current attempt in `get_worker`.
3. Inspect `get_worker_diff`. Record the decision with `note_worker`. Use `resume_worker` with a reproduction or `land_worker` for accepted work. A confirmed land releases the clean checkout without polling. The branch, diff and evidence remain available. Verify the integrated scenario.
4. After a restart, match the existing IDs with `find_works` before creating replacements. **Done is not landed.**

## Profiles and limits

Set the same `SUPERVISOR_HOME` in the client and board. Both files below are optional and belong in that directory.

- [model-policy.json example](examples/rolling-queue/model-policy.example.json): choose supported models and efforts. Pass the same `worker_profile` (`standard`, `complex`, `mechanical` or `economy`) to probe and worker.
- `session-limits.json`: `{"version":1,"maxReturns":{"demo":10}}` allows ten returns per task in session `demo`, not counting the first run. Other sessions are unaffected. On `session_returns_exhausted`, inspect the task rather than retrying.

[Rolling queue examples](examples/rolling-queue/README.md) include a read-only status command, model slot management during tests and structured review. They are building blocks, **not a bundled auto-dispatcher**. Missing or inconsistent review output is not an approval.

## Workers on DeepSeek

Any worker can run on the DeepSeek API instead of ChatGPT, chosen per worker with one `model` string: some workers on ChatGPT, others on DeepSeek, in the same batch. Worktrees, `owned_paths`, acceptance, landing and the board stay the same — only the model and the bill change. Codex talks to DeepSeek through its `model_providers` mechanism.

The provider bills its own API usage. Check [current rates](https://api-docs.deepseek.com/quick_start/pricing/).

1. **Add the provider** to the Codex config the workers use (`$CODEX_HOME/config.toml`):
   ```toml
   [model_providers.deepseek]
   name = "DeepSeek"
   base_url = "https://api.deepseek.com"
   env_key = "DEEPSEEK_API_KEY"
   wire_api = "responses"
   ```
2. **Supply the key** via `DEEPSEEK_API_KEY` in the MCP server environment. Keep it out of shell history and Git.
3. **Dispatch** with the provider in front of the model:
   ```json
   { "model": "deepseek/deepseek-flash", "reasoning_effort": "high" }
   ```

If `$CODEX_HOME/catalogs/deepseek.json` exists, the fork passes it to Codex as `model_catalog_json` for DeepSeek runs only: it tells Codex the model's context window and reasoning levels. Any other provider in `model_providers` works the same way: `<provider>/<model>`.

## Tools

Fifteen by default; `facts`, `review` and `get_artifact` are added with `AGENT_SUPERVISOR_TOOLS=all`. Full arguments: [tool reference](docs/reference.en.md).

| Tool | What it does |
|---|---|
| `preflight_worker` | Runs a short environment probe before dispatch; this also uses model tokens |
| `create_worker` | Starts one worker on one task in its own worktree: files it may change, acceptance, model, effort |
| `resume_worker` | Continues the same worker with feedback; can rebase first or return a private text conflict for repair |
| `cancel_worker` | Stops a worker or its acceptance run; its worktree and changes stay |
| `poll_workers` | Compact table of every worker, then only what changed since the last cursor |
| `wait_workers` | Waits until the given workers finish, 60 s by default |
| `get_worker` | One worker: status, report, real commands with exit codes, acceptance |
| `get_worker_diff` | File index, then patches page by page. With a missing checkout or .git, only committed changes can be recovered; this does not authorize landing. |
| `ask_worker` | A side question to a read-only fork of the worker's thread |
| `land_worker` | Lands accepted work and recognizes exact squashes and unchanged CRLF checkouts. Use `manual_integration` to record an exact manual or grouped integration without replaying it or changing test results. |
| `verify_push` | Proves the landed commit is on the remote branch |
| `cleanup` | Plans and removes worktrees that are safe to remove |
| `find_works` | Finds workers of a session or by text |
| `describe_session` | Records a batch's title, objective and default acceptance |
| `note_worker` | Records a lead decision (including escalated and legacy fable); review_ok requires a settled run and passed or explicitly waived acceptance |

## Configuration

Windows CI: set `privateLibTarget: true` in a provisioned session Cargo cache policy to run eligible library tests directly on leased lanes. See [Windows](docs/reference.en.md#windows) for constraints and receipts.

In the same session policy, `rejectBlockedDelivery: true` rejects an explicitly blocked submission before building only with an empty change list and a Git tree identical to its base. `blocked_no_changes` is a failure, not a test pass. Follow-ups, verifiers without owned paths and required review gates keep their normal path.

| Variable | What it does |
|---|---|
| `SUPERVISOR_HOME` | where the state, logs and worktrees live (default: `~/.agent-supervisor`) |
| `SUPERVISOR_WORKTREES_DIR` | optional directory for new worktrees; each worker records its root |
| `SUPERVISOR_MANAGED_WORKTREES_DIRS` | trusted absolute roots for older worktrees (PATH separator) |
| `AGENT_SUPERVISOR_NO_AUTO_CLEANUP` | set to `1` to disable automatic removal, including after landing |
| `SUPERVISOR_UI_CHECKS` | `parallel` enables overlap for recognized suites only |
| `CODEX_HOME` | a separate Codex config for the workers: its own login, `AGENTS.md`, model providers |
| `CODEX_BIN` | the Codex executable, when it is not found on `PATH` |
| `AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS` | how long worktrees that were never landed are kept |
| `SUPERVISOR_WEB_PORT` | board port (default `7877`) |
| `AGENT_SUPERVISOR_RUNNER_<NAME>` | path to a runner module other than the built-in `codex` and `claude` |

From the checkout, run `node src/interface/bin/cli.js --help create_worker` to inspect the worker arguments.

## How this differs from built-in subagents

The lead still decides what to delegate and what to accept. Supervisor starts separate CLI processes and records their attempts, checks and landing commits in SQLite. A new lead can find the workers by session ID, inspect the diff and continue without relying on the original conversation.

Use a built-in subagent for a quick second opinion. Use Supervisor when several changes need separate file ownership, test evidence and a reviewable handoff. It does not wake a sleeping lead or approve its own results.

## State and uninstall

By default the state lives under `SUPERVISOR_HOME` (`~/.agent-supervisor` by default): `data/supervisor.sqlite` is the ledger, `data/runs/<taskId>.jsonl` is Codex's raw output, `worktrees/<taskId>/` holds each worker's checkout. The MCP server and the board must point at the same directory.

To disconnect, use the commands for the clients you registered. Uninstall the global package only if you installed it. Keep your database, worktrees and any customized skills until you have checked for unmerged work.

```bash
npm uninstall -g agent-supervisor-mcp
claude mcp remove -s user agent-supervisor
codex mcp remove agent-supervisor
```

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Missing from `claude mcp list` | The server was not registered | `node src/interface/bin/setup.js` |
| Worker `failed` at once, `spawn codex ENOENT` | No codex on the process `PATH` | Set `CODEX_BIN` |
| `codex only resolved to a shell shim` | Windows found only the `.cmd`; the package files are gone | Reinstall `@openai/codex`, or point `CODEX_BIN` at `codex.exe` |
| `Cannot find module 'node:sqlite'` | Node older than 22.13.0 | Upgrade Node |
| Worker is `lost` | The worker or its run process was killed | Read the events, then `resume_worker` |
| Worker is `timed_out` | Its time budget ran out and it was stopped | Read what it left; `resume_worker`, or `followup_of` with new `limits` |
| `git add` fails with `index.lock: Operation not permitted` | The sandbox makes `.git` read-only on purpose | Let `land_worker` commit with `commit_message` |
| `owned_paths overlap with active worker(s)` | Two workers claimed the same paths | Split the work differently, or cancel the one holding them |
| `acceptance_stale` on landing | Acceptance passed on an older base | `resume_worker` with `rebase_onto: "HEAD"` |
| The board is empty | The board and the MCP server use different `SUPERVISOR_HOME` | Point both at the same directory |
| `port 7877 ... is already in use` | A board is already running | Open that one, or change `SUPERVISOR_WEB_PORT` |

## Known limitations

- A worktree is cut from a commit. Uncommitted changes in your checkout are not in it.
- Only the working directory is isolated. Temp directories, databases and ports are shared.
- The guard blocks direct file writes, but it is not a filesystem sandbox: a script you allowed can have side effects outside its declared paths. The diff check before landing is what catches them.
- Acceptance checks what you wrote in `acceptance` and nothing else. The rest is the lead reading the diff.
- The client's MCP tool timeout is a hard wall, so one `wait_workers` call cannot wait to the end. Call it again.

## Documentation

- [Tool reference](docs/reference.en.md) · [Architecture](docs/architecture.md) · [Writing a runner](docs/runner.md)
- Upstream project and its docs: [zriyox/agent-supervisor-mcp](https://github.com/zriyox/agent-supervisor-mcp), [agent-supervisor.zriyo.com](https://agent-supervisor.zriyo.com)

## Other Projects by [@timoncool](https://github.com/timoncool)

| Project | Description |
|---|---|
| [Ultimate Music Studio](https://github.com/timoncool/YuE2-Studio) | Create songs with several local music engines and manage them in one library. |
| [VideoSOS](https://github.com/timoncool/videosos) | Generate media and edit video on a desktop timeline. |
| [ACE-Step Studio](https://github.com/timoncool/ACE-Step-Studio) | Standalone music studio. New engine updates ship in Ultimate Music Studio. |

## Authors

- **zriyo** — original author of [agent-supervisor-mcp](https://github.com/zriyox/agent-supervisor-mcp)
- **Nerual Dreming** — this fork — [Telegram](https://t.me/nerual_dreming) | [neuro-cartel.com](https://neuro-cartel.com) | [ArtGeneration.me](https://artgeneration.me)

## Support the Author

I build open-source software and do AI research. Most of what I create is free and available to everyone. Your donations help me keep creating without worrying about where the next meal comes from =)

<!-- donate:start -->
<p>
<a href="https://app.lava.top/products/b2b5622d-76aa-4f3f-a551-863974877dc5/46fa7e6f-7a34-4c7c-b171-fab47d03eae0?currency=USD"><img src=".github/donate/en-lava-button-7bb523e7.svg" alt="From any country, including China. One-time donation · Monthly support. Visa · Mastercard · Apple Pay · PayPal · JCB · Diners Club · Discover · PIX · SEPA · iDEAL / Wero · Bancontact · MB WAY · Mir · SBP" width="450"></a>&nbsp;&nbsp;<a href="https://boosty.to/neuro_art"><img src=".github/donate/en-boosty-button-024a53dd.svg" alt="From Russia, Belarus or CIS. Monthly subscription. Visa / Mastercard from any country (USD, EUR) · Russian cards (Mir) · SBP · SberPay" width="370"></a>
</p>
<p>
<a href="https://github.com/timoncool/timoncool/blob/main/DONATE.md"><b>All the ways to support, with instructions</b></a> · <a href="https://timoncool.github.io/ACE-Step-Studio/donate.html">on the site</a>
</p>
<!-- donate:end -->

## Star History

<a href="https://github.com/timoncool/agent-supervisor-mcp/stargazers">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="docs/stars-dark.svg" />
   <source media="(prefers-color-scheme: light)" srcset="docs/stars-light.svg" />
   <img alt="Star History Chart" src="docs/stars-light.svg" />
 </picture>
</a>

## License

[MIT](LICENSE) — © zriyo; changes in this fork © Nerual Dreming, under the same license.
