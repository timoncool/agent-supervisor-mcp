import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { stateRoot, defaultDevin } from "./runtime-env.mjs";
const DEVIN_BIN = process.env.DEVIN_BIN || defaultDevin;
const DEVIN_CONFIG = process.env.SUPERVISOR_DEVIN_CONFIG || join(stateRoot,"devin-worker-config.json");
const TMP_DIR = join(stateRoot,"tmp");

function parseArgs(argv) {
  const options = { model: "swe-2-1-medium", permissionMode: "read-only", resumeId: null, cwd: null };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--model") options.model = argv[++index];
    else if (argv[index] === "--permission-mode") options.permissionMode = argv[++index];
    else if (argv[index] === "--resume") options.resumeId = argv[++index];
    else if (argv[index] === "--cwd") options.cwd = argv[++index];
  }
  return options;
}

async function readStdin() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function rateLimitWaitMs(output) {
  const at = output.match(/at (\d{2}):(\d{2}) UTC/i);
  if (at) {
    const now = Date.now();
    const target = new Date();
    target.setUTCHours(Number(at[1]), Number(at[2]), 0, 0);
    let wait = target.getTime() - now + 10_000;
    if (wait <= 0) wait += 24 * 60 * 60 * 1000;
    return Math.min(wait, 45 * 60 * 1000);
  }
  const reset = output.match(/reset in (\d+)\s*(second|minute)s?/i);
  if (reset) {
    return Number(reset[1]) * (reset[2].toLowerCase() === "minute" ? 60_000 : 1000) + 10_000;
  }
  return 65_000;
}

function pickPermissionOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const kindOf = (option) => String(option?.kind ?? option?.optionId ?? "").toLowerCase();
  return options.find((option) => kindOf(option) === "allow_once")?.optionId ?? null;
}

function toolType(kind) {
  return kind === "edit" ? "file_change" : "command_execution";
}

function toolChanges(call) {
  const locations = Array.isArray(call?.locations) ? call.locations : [];
  return locations.map((location) => ({ path: location?.path ?? location, kind: "update" })).filter((change) => change.path);
}

// One ACP conversation: initialize, session/new (or session/load on resume),
// session/prompt, streaming session/update notifications back out as the Codex
// JSONL events the supervisor's state machine understands.
function runAcp({ prompt, model, resumeId, cwd, permissionMode }) {
  return new Promise((resolvePromise) => {
    const workDir = cwd || process.cwd();
    const cargoTarget = process.env.SUPERVISOR_CARGO_TARGET;
    const args = [...(existsSync(DEVIN_CONFIG) ? ["--config", DEVIN_CONFIG] : []), "acp", "--process-model=in-process", "--model", model];
    const env = cargoTarget ? { ...process.env, CARGO_TARGET_DIR: cargoTarget } : process.env;
    const child = spawn(DEVIN_BIN, args, { cwd: workDir, env, windowsHide: true });

    let stderr = "";
    let settled = false;
    let nextId = 1;
    let sessionId = null;
    let agentText = "";
    const calls = new Map();
    const tools = new Map();
    const rl = createInterface({ input: child.stdout });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { child.stdin.end(); } catch {}
      resolvePromise({ ...result, sessionId, stderr });
    };

    const send = (message) => {
      try { child.stdin.write(JSON.stringify(message) + "\n"); } catch {}
    };

    const call = (method, params) => new Promise((resolveCall, rejectCall) => {
      const id = nextId++;
      calls.set(id, { resolveCall, rejectCall, method });
      send({ jsonrpc: "2.0", id, method, params });
    });

    const failTurn = (message) => {
      emit({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: message } });
      emit({ type: "turn.failed", error: { message } });
      finish({ code: 1, error: message });
    };

    const completeTurn = (stopReason) => {
      emit({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: agentText.trim() } });
      emit({ type: "turn.completed" });
      finish({ code: 0, stopReason });
    };

    const onToolCall = (update) => {
      const id = update?.toolCallId ?? update?.id ?? `tool-${Date.now()}`;
      const kind = update?.kind ?? "other";
      const title = update?.title ?? kind;
      tools.set(id, { kind, title });
      const type = toolType(kind);
      const item = { id, type, command: title };
      const changes = toolChanges(update);
      if (type === "file_change" && changes.length) item.changes = changes;
      emit({ type: "item.started", item });
    };

    const onToolCallUpdate = (update) => {
      const id = update?.toolCallId ?? update?.id;
      const known = tools.get(id) ?? { kind: update?.kind ?? "other", title: update?.title ?? "tool call" };
      const type = toolType(known.kind);
      const status = update?.status ?? "completed";
      const item = {
        id,
        type,
        command: update?.title ?? known.title,
        status,
        exit_code: status === "completed" ? 0 : status === "failed" ? 1 : null,
      };
      const changes = toolChanges(update);
      if (type === "file_change" && changes.length) item.changes = changes;
      const output = typeof update?.content === "string" ? update.content : null;
      if (output) item.aggregated_output = output.slice(-4000);
      emit({ type: "item.completed", item });
    };

    const onUpdate = (params) => {
      const update = params?.update;
      if (!update) return;
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        if (update.content?.type === "text") agentText += update.content.text ?? "";
      } else if (kind === "tool_call") {
        onToolCall(update);
      } else if (kind === "tool_call_update") {
        onToolCallUpdate(update);
      } else if (kind === "agent_thought_chunk" || kind === "plan" || kind === "usage_update") {
        // thinking and usage noise: the board already shows them through phase
      }
    };

    const answerRequest = (message) => {
      const reply = { jsonrpc: "2.0", id: message.id };
      if (message.method === "session/request_permission") {
        const title = String(message.params?.toolCall?.title || "");
        const isMcp = /\bCalling\b.+\bfrom\b/i.test(title);
        if (isMcp || permissionMode !== "workspace-write" || !existsSync(DEVIN_CONFIG)) {
          const rejectOpt = (message.params?.options || []).find((o) => /reject|deny/i.test(String(o?.kind || o?.optionId || "")));
          reply.result = rejectOpt
            ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
            : { outcome: { outcome: "cancelled" } };
        } else {
          const optionId = pickPermissionOption(message.params?.options);
          if (optionId) {
            reply.result = { outcome: { outcome: "selected", optionId } };
          } else {
            reply.result = { outcome: { outcome: "cancelled" } };
          }
        }
      } else {
        reply.error = { code: -32601, message: `the supervisor shim does not provide ${message.method}` };
      }
      send(reply);
    };

    const start = async () => {
      emit({ type: "turn.started" });
      await call("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "agent-supervisor", version: "1.0" },
      });
      let created = null;
      if (resumeId) {
        try {
          created = await call("session/load", { sessionId: resumeId, cwd: workDir, mcpServers: [] });
        } catch {
          created = null;
        }
      }
      if (!created) created = await call("session/new", { cwd: workDir, mcpServers: [] });
      sessionId = created?.sessionId ?? resumeId ?? `devin-${process.pid}-${Date.now()}`;
      emit({ type: "thread.started", thread_id: sessionId });
      const result = await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      const stopReason = result?.stopReason ?? "end_turn";
      if (stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "refusal") {
        completeTurn(stopReason);
      } else if (stopReason === "cancelled") {
        failTurn("agent cancelled the turn");
      } else {
        completeTurn(stopReason);
      }
    };

    rl.on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      let message;
      try { message = JSON.parse(text); } catch { return; }
      if (message.method && message.id !== undefined && message.id !== null) {
        answerRequest(message);
        return;
      }
      if (message.method === "session/update") {
        onUpdate(message.params);
        return;
      }
      if (message.id !== undefined && calls.has(message.id)) {
        const pending = calls.get(message.id);
        calls.delete(message.id);
        if (message.error) {
          const detail = `${message.error.message ?? "agent error"} ${JSON.stringify(message.error.data ?? "")}`.trim();
          pending.rejectCall(new Error(detail));
        } else {
          pending.resolveCall(message.result ?? {});
        }
      }
    });

    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => failTurn(`failed to start devin acp: ${error.message}`));
    child.on("close", (code) => {
      if (settled) return;
      for (const pending of calls.values()) pending.rejectCall(new Error(`devin acp exited ${code}`));
      calls.clear();
      failTurn(`devin acp exited ${code}: ${stderr.trim().slice(-500)}`);
    });

    start().catch((error) => {
      if (/free model rate limit/i.test(error.message)) {
        finish({ code: 1, error: error.message, rateLimited: true });
        return;
      }
      failTurn(error.message);
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const initialPrompt = await readStdin();
  mkdirSync(TMP_DIR, { recursive: true });

  let result = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    result = await runAcp({
      prompt: initialPrompt,
      model: options.model,
      permissionMode: options.permissionMode,
      resumeId: options.resumeId,
      cwd: options.cwd,
    });
    const combined = `${result?.error ?? ""}\n${result?.stderr ?? ""}`;
    if (!(result?.code !== 0 && /free model rate limit/i.test(combined) && attempt < 3)) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, rateLimitWaitMs(combined)));
  }

  process.exitCode = result?.code ?? 1;
}

main().catch((error) => {
  emit({ type: "thread.started", thread_id: `devin-${process.pid}-${Date.now()}` });
  emit({ type: "turn.started" });
  emit({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: error.message } });
  emit({ type: "turn.failed", error: { message: error.message } });
  process.exitCode = 1;
});
