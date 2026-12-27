import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { runGitAsync } from "./git.js";

export const within = (dir, file) => {
  const name = relative(dir, file);
  return !!name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
};

// Host-side preparation is restricted to a private worker or the host's
// disposable rehearsal checkout. Neither the main tree nor a sibling fits.
export async function privateCheckout(cwd, worker, integration) {
  const dir = await realpath(cwd);
  const project = await realpath(worker.project_root);
  const checkout = await realpath(worker.worktree_path);
  const expected = integration ? within(resolve(checkout, ".."), dir) && !within(checkout, dir) &&
    dir !== checkout && /^\.verify-[^\\/]+[\\/]checkout$/.test(relative(resolve(checkout, ".."), dir)) : !relative(dir, checkout);
  if (!expected || !relative(dir, project) || !(await lstat(join(dir, ".git"))).isFile()) {
    throw new Error("linked_checkout_required");
  }
  const common = await runGitAsync(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const origin = await runGitAsync(project, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (relative(await realpath(common), await realpath(origin))) throw new Error("checkout_mismatch");
  return dir;
}
