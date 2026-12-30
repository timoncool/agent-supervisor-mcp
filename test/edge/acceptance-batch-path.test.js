import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptanceScript } from "../../src/app/acceptance-command.js";

test("Git Bash preserves literal Windows batch paths, not shell expressions", () => {
  const cmd = "cmd /c D:\\ci\\probe-test.bat";
  assert.equal(acceptanceScript(cmd, "win32"), "MSYS2_ARG_CONV_EXCL='*' cmd.exe /d /c 'D:\\ci\\probe-test.bat'");
  assert.equal(acceptanceScript(cmd, "linux"), cmd);
  for (const x of [cmd + " && echo x", cmd + " arg", cmd + "\n", "cmd /c C:\\..\\a.cmd",
    "cmd /c C:\\%path%\\foo.bat", "cmd /c C:\\bad'file.cmd"]) {
    assert.equal(acceptanceScript(x, "win32"), x);
  }
});
