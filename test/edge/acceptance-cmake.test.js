import test from "node:test";
import assert from "node:assert/strict";
import { runAcceptance } from "../../src/app/acceptance.js";

test("Git Bash passes native CMake flags literally without disabling POSIX path conversion", {
  skip: process.platform !== "win32"
}, async () => {
  const env = { ...process.env, MSYS2_ARG_CONV_EXCL: "-DORIGINAL=" };
  delete env.MSYS_NO_PATHCONV;
  const command = "node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- " +
    "-DCMAKE_C_FLAGS=/utf-8 \"-DCMAKE_CXX_FLAGS=/utf-8 /EHsc\" " +
    "-DOpenMP_C_FLAGS=/openmp:experimental -DOpenMP_CXX_FLAGS=/openmp:experimental " +
    "-DORIGINAL=/keep /usr/bin";
  const result = await runAcceptance([command], { cwd: process.cwd(), env });
  assert.equal(result.passed, true, result.checks[0].output_tail);
  const args = JSON.parse(result.checks[0].output_tail.trim());
  assert.deepEqual(args.slice(0, 5), [
    "-DCMAKE_C_FLAGS=/utf-8", "-DCMAKE_CXX_FLAGS=/utf-8 /EHsc",
    "-DOpenMP_C_FLAGS=/openmp:experimental", "-DOpenMP_CXX_FLAGS=/openmp:experimental",
    "-DORIGINAL=/keep"
  ]);
  assert.match(args[5], /^[a-z]:[\\/]/i);
  assert.equal(env.MSYS2_ARG_CONV_EXCL, "-DORIGINAL=");
});
