// A standalone npm CLI has no MSIX identity. Never pass the desktop
// process's registration claim to it. Keep the sandbox and policy intact.
export function desktopOnlyKeys(env, cli, platform = process.platform) {
  if (platform !== "win32" || !/(?:^|\/)@openai\/(?:codex\/bin\/codex\.js|codex-win32-(?:x64|arm64)\/vendor\/(?:x86_64|aarch64)-pc-windows-msvc\/bin\/codex\.exe)$/i.test(String(cli).replaceAll("\\", "/"))) {
    return [];
  }
  return Object.keys(env).filter(key => key.toUpperCase() === "CODEX_WINDOWS_REGISTERED_CORE");
}

export function standaloneCodexEnv(env, cli, platform = process.platform) {
  const keys = desktopOnlyKeys(env, cli, platform);
  if (!keys.length) return env;
  const child = { ...env };
  for (const key of keys) delete child[key];
  return child;
}
