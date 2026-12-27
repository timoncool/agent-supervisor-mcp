// Cargo and rustc include absolute source paths in build inputs. A different
// linked checkout on every turn invalidates even byte-identical dependencies.
// Only during the exact host command, expose the SAME directory under a
// stable, single-owner name beside the worker worktrees. No copying source,
// replacing --target-dir, sharing an index, or trusting the previous verdict.
import { createHash } from "node:crypto";
import { lstat, realpath, symlink, unlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { privateCheckout } from "./private-checkout.js";

export async function withCargoSeat({ cwd, worker, target, integration }, run) {
  const checkout = await privateCheckout(cwd, worker, integration);
  const parent = dirname(await realpath(worker.worktree_path));
  const tag = createHash("sha256").update(JSON.stringify([worker.project_root, worker.session_id, target])).digest("hex").slice(0, 24);
  const alias = join(parent, ".cargo-seat-" + tag);
  // The parent is the same for every worker, preserving inherited config.
  // Never follow, replace, or clean a pre-existing link, even after a crash.
  try { await symlink(checkout, alias, "junction"); }
  catch { return run(checkout, false); }
  const before = await lstat(alias, { bigint: true });
  async function intact() {
    const current = await lstat(alias, { bigint: true });
    if (!before.isSymbolicLink() || !current.isSymbolicLink() || current.dev !== before.dev ||
        current.ino !== before.ino || relative(checkout, await realpath(alias))) {
      throw new Error("cargo_seat_changed");
    }
  }
  try {
    await intact();
    return await run(alias, true);
  } finally {
    // Operate only on our reparse point, never on its contents.
    await intact();
    await unlink(alias);
  }
}
