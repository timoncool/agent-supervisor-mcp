import assert from "node:assert/strict";
import test from "node:test";
import { acceptanceScript } from "../../src/app/acceptance.js";

test("only a local literal Windows version probe is adapted for Bash", () => {
  for (const launcher of ["tsc", "tsc6"]) {
    const c = ".\\frontend\\node_modules\\.bin\\" + launcher + ".cmd --version";
    assert.equal(acceptanceScript(c, "win32"), "./frontend/node_modules/.bin/" + launcher + ".cmd --version");
    for (const other of [c + " && echo x", c + "\nfoo", c.replace("frontend", ".."), c.replace("frontend", "$dir"), c.replace("--version","--build"), '"' + c + '"']) {
      assert.equal(acceptanceScript(other, "win32"), other);
    }
    assert.equal(acceptanceScript(c, "linux"), c);
  }
});
