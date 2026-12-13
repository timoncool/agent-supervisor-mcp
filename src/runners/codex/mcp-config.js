import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexHome } from "../../infra/paths.js";

export function configuredMcpServers(configText) {
  const names = new Set();
  for (const line of String(configText ?? "").split("\n")) {
    const match = line.match(/^\s*\[mcp_servers\.(?:"([^"]+)"|([^\].]+))\]\s*(?:#.*)?$/);
    if (match) names.add(match[1] ?? match[2]);
  }
  return names;
}

// The providers the Codex config defines: a [model_providers.<name>] table
// (or one of its sub-tables), or a <name> = { ... } / <name>.key = ... line
// under [model_providers].
export function configuredModelProviders(configText) {
  const names = new Set();
  let inProviders = false;
  for (const line of String(configText ?? "").split("\n")) {
    // Any header ends the section, an array of tables ([[x]]) included.
    const header = line.match(/^\s*(\[\[?)([^\]]+)\]\]?\s*(?:#.*)?$/);
    if (header) {
      const table = header[1] === "[[" ? "" : header[2].trim();
      inProviders = table === "model_providers";
      const named = table.match(/^model_providers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))/);
      if (named) names.add(named[1] ?? named[2]);
      continue;
    }
    if (!inProviders) continue;
    const key = line.match(/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*[.=]/);
    if (key) names.add(key[1] ?? key[2]);
  }
  return names;
}

// The key path is written bare: `-c mcp_servers.name.enabled=false`. A
// quoted name (`mcp_servers."name".enabled`) is taken by codex as a new
// server literally called "name", quotes included, with no transport, and
// the whole config then fails to load.
export function disableMcpServerArgs(configText, names = null) {
  const configured = configuredMcpServers(configText);
  const selected = names ? [...configured].filter((name) => names.has(name)) : [...configured];
  const args = [];
  for (const name of selected) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    args.push("-c", `mcp_servers.${name}.enabled=false`);
  }
  return args;
}

export function codexConfigText() {
  try {
    return readFileSync(join(codexHome, "config.toml"), "utf8");
  } catch {
    return "";
  }
}

export function supervisorMcpDisableArgs() {
  return disableMcpServerArgs(codexConfigText(), new Set(["agent-supervisor", "codex-supervisor"]));
}
