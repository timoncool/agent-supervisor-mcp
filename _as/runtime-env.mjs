// Isolated from desktop configuration. No site-specific settings or credentials.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
export const stateRoot=dirname(fileURLToPath(import.meta.url));
export const codexJs=join(process.env.APPDATA || join(homedir(),".local"),"npm/node_modules/@openai/codex/bin/codex.js");
export const defaultDevin=process.platform==="win32"
  ? join(process.env.LOCALAPPDATA||".","Programs/Devin/resources/app/extensions/windsurf/devin/bin/devin.exe") : "devin";
export function runtimeEnv() {
  return {...process.env,
    SUPERVISOR_HOME:stateRoot,
    CODEX_HOME:process.env.SUPERVISOR_CODEX_HOME || join(stateRoot,"codex-home"),
    AGENT_SUPERVISOR_RUNNER_DEVIN:process.env.AGENT_SUPERVISOR_RUNNER_DEVIN || join(stateRoot,"devin-runner.mjs"),
    AGENT_SUPERVISOR_RUNNER_QWEN:process.env.AGENT_SUPERVISOR_RUNNER_QWEN || join(stateRoot,"qwen-runner.mjs")
  };
}
