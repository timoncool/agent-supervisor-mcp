#!/usr/bin/env node
import { runtimeEnv } from "./runtime-env.mjs";
import { standaloneCodexEnv } from "./standalone-codex-env.mjs";
const merged=runtimeEnv();
const clean=standaloneCodexEnv(merged,merged.CODEX_BIN);
for(const key of Object.keys(process.env))if(!Object.hasOwn(clean,key))delete process.env[key];
Object.assign(process.env,clean);
await import("../src/interface/bin/cli.js");
