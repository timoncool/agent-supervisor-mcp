import { fileURLToPath } from "node:url";
import { realpathSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "rolling-queue-test-")));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
copyFileSync(new URL("./model-policy.json", import.meta.url), join(home, "model-policy.json"));
process.env.SUPERVISOR_HOME = home;
process.env.CODEX_HOME = join(home, "codex");
process.env.CODEX_BIN = fileURLToPath(new URL("../../../test/fixtures/fake-codex.js", import.meta.url));
process.env.AGENT_SUPERVISOR_SKIP_SKILL_SYNC = "1";
process.env.AGENT_SUPERVISOR_NO_UPDATE_CHECK = "1";
