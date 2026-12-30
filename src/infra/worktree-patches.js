import { runGit } from "./git.js";

// Read ordinary patches together. --no-renames matches the old per-path
// view (including a rename's destination as an addition). Accept only a
// one-to-one match of complete Git headers, never guess from a file index.
function batch(cwd, base, files) {
  if (files.length < 2) return null;
  try {
    const output = runGit(cwd,
      ["--literal-pathspecs", "diff", "--no-renames", base, "--", ...files.map(file => file.path)],
      { timeout: 15000, noOptionalLocks: true, rawPaths: true, trim: false, maxBuffer: 16 << 20 });
    const patches = output.split(/(?=^diff --git )/m);
    if (patches.length !== files.length) return null;
    const result = new Map();
    for (const [index, file] of files.entries()) {
      const expected = "diff --git a/" + file.path + " b/" + file.path + "\n";
      if (!patches[index].startsWith(expected)) return null;
      result.set(file, patches[index]);
    }
    return result;
  } catch {
    // Large output, unusual config, or a long argument list: retry individually.
    return null;
  }
}

// Lazy per-request chunks keep the shared character budget authoritative:
// a summary with zero budget does not start a patch subprocess at all.
export function patchReader(files, cwd, base, single) {
  let end = 0;
  let patches;
  let index = 0;
  return file => {
    if (index === end) {
      end = Math.min(files.length, index + 64);
      const tracked = files.slice(index, end).filter(item => item.status !== "untracked");
      patches = batch(cwd, base, tracked);
    }
    index++;
    return patches?.get(file) ?? single(cwd, base, file);
  };
}
