#!/usr/bin/env node
import "../../app/compose.js";
import { readFile } from "node:fs/promises";
import { STOP_GRACE_MS } from "../../app/side-chat.js";
import { existsSync } from "node:fs";
const { replayQueueLandings } = await import(existsSync(new URL("../../../../_as/queue-wake-cli-d373796.mjs",import.meta.url))
  ? "../../app/queue-land-event-cli-d373796.js" : "../../app/queue-land-event.js");
import { TOOLS, OPTIONAL_TOOLS } from "../mcp/tools/index.js";

const tools = [...TOOLS, ...OPTIONAL_TOOLS];
const usage = "Usage: agent-supervisor <tool> [--args '<json>' | --args-file <path> | --strict-args '<json>']";

// SIGTERM waits this long past a side turn's kill, so the turn row is written.
const SETTLE_MARGIN_MS = 2000;

// The CLI's own refusals go to stderr; stdout carries only a tool's response.
function refuse(error) {
  console.error(JSON.stringify(error));
  return 2;
}

const invalidArguments = (message) => refuse({ error: "invalid_arguments", message });

async function main([name, ...options]) {
  if (name === undefined || (name === "--help" && options.length === 0)) {
    console.log(usage);
    for (const [tool, { description }] of tools) console.log(`\n${tool}: ${description}`);
    return 0;
  }

  if (name === "--help" && options.length === 1) {
    [name] = options;
    options = ["--help"];
  }

  const tool = tools.find(([toolName]) => toolName === name);
  if (!tool) return refuse({ error: "unknown_tool" });
  const [, { description, inputSchema }, handler] = tool;
  const [flag, value] = options;
  if (flag === "--help" && options.length === 1) {
    const keys = Object.keys(inputSchema.shape);
    console.log(`${name}: ${description}\nArguments: ${keys.length ? keys.join(", ") : "(none)"}`);
    return 0;
  }

  let args = {};
  if (options.length > 0) {
    if (options.length !== 2 || !["--args", "--args-file", "--strict-args"].includes(flag)) {
      return invalidArguments(usage);
    }
    try {
      const json = flag === "--args-file" ? await readFile(value, "utf8") : value;
      args = JSON.parse(json);
    } catch (error) {
      return invalidArguments(error.message);
    }
  }
  // A new owner must never talk to an older receiver that silently drops
  // prepared_head or expected_run and executes the legacy, unpinned action.
  // Older binaries reject the flag itself before calling any handler.
  const schema = flag === "--strict-args" ? inputSchema.strict() : inputSchema;
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return invalidArguments(`${issue.path.join(".") || "arguments"}: ${issue.message}`);
  }

  // The first Ctrl+C asks the tool to stop: wait_workers and ask_worker
  // return what they have. A tool that cannot stop part way finishes; a
  // second Ctrl+C exits at once, even before a stopped side turn is killed
  // and recorded. SIGTERM, as a harness sends on its own timeout, asks the
  // same and exits after a grace that outlasts a side turn's kill, so the
  // turn is recorded before the process goes.
  const controller = new AbortController();
  const interrupt = () => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
    console.error(`${name}: interrupted; press Ctrl+C again to exit now`);
  };
  let grace = null;
  const terminate = () => {
    controller.abort();
    grace ??= setTimeout(() => process.exit(143), STOP_GRACE_MS + SETTLE_MARGIN_MS);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    // WAKE itself can use get_worker to inspect the worker it was signalled about.
    if (name !== "get_worker") await replayQueueLandings();
    const result = await handler(parsed.data, { signal: controller.signal, oneShot: true });
    process.stdout.write(`${result.content[0].text}\n`);
    return result.isError ? 1 : 0;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    clearTimeout(grace);
  }
}

process.exitCode = await main(process.argv.slice(2));
