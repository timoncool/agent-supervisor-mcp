// The dispatcher's context files, handed to the worker in full on its first
// run so it can start editing without spending tool calls on reading them.
// The entries are the source refs buildHandoff has just checked ({ path,
// sha256 }: absolute, a regular file of at most 5 MB, refused if it drifted
// from what dispatch pinned). A file is inlined only while it still has that
// hash, which guards the moment between that check and this read. The size
// is checked first and the read itself stops one byte past the budget, so a
// file that grew in between is skipped, not pulled into memory.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export const MAX_INLINE_CONTEXT_CHARS = 120000;

const defaults = {
  read: async (path, limit) => {
    // Non-blocking, and checked again on the open descriptor: a path swapped
    // for a FIFO or device after lstat is refused instead of read.
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
      const buffer = Buffer.alloc(limit + 1);
      const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
  // lstat, as buildHandoff checks it: a path swapped for a symlink, device or
  // FIFO since then is skipped rather than read without bound.
  size: async (path) => {
    const info = await lstat(path);
    if (!info.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    return info.size;
  }
};

// Returns the prompt section and how many files went in whole.
export async function inlineContextFiles(refs, { maxChars = MAX_INLINE_CONTEXT_CHARS, read = defaults.read, size = defaults.size } = {}) {
  const entries = (refs ?? []).filter((ref) => ref?.path);
  if (entries.length === 0) return { text: "", included: 0 };
  const blocks = [];
  const skipped = [];
  let used = 0;
  for (const { path, sha256 } of entries) {
    try {
      // A UTF-8 character is at most 4 bytes: past that, it cannot fit.
      const limit = (maxChars - used) * 4;
      if (await size(path) > limit) {
        skipped.push(`${path} (over the ${maxChars}-character inline budget)`);
        continue;
      }
      const bytes = await read(path, limit);
      if (bytes.length > limit) {
        skipped.push(`${path} (over the ${maxChars}-character inline budget)`);
        continue;
      }
      if (!sha256) {
        skipped.push(`${path} (no recorded hash to check it against)`);
        continue;
      }
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
        skipped.push(`${path} (changed while the prompt was built)`);
        continue;
      }
      const body = bytes.toString("utf8");
      if (used + body.length > maxChars) {
        skipped.push(`${path} (over the ${maxChars}-character inline budget)`);
        continue;
      }
      used += body.length;
      blocks.push(`<file path="${path}">\n${body}\n</file>`);
    } catch (error) {
      skipped.push(`${path} (unreadable: ${error.code ?? error.message})`);
    }
  }
  const sections = [];
  if (blocks.length > 0) sections.push(`Context files, included in full. Work from these; do not read them again.\n${blocks.join("\n")}`);
  if (skipped.length > 0) {
    const lead = blocks.length > 0 ? "Not included, read only if you need them:" : "Context files, not included here; read them yourself:";
    sections.push(`${lead}\n${skipped.map((line) => `- ${line}`).join("\n")}`);
  }
  return { text: sections.join("\n"), included: blocks.length };
}
