import { existsSync } from "node:fs";
import { git, hasChanges } from "./git.js";
import { log } from "./log.js";
import type { Run } from "./steps.js";

/** `keel clean`: a worktree can be big (node_modules), and nothing needs it once the branch is done. */
export function clean({ config, state }: Run, opts: { force?: boolean }) {
  const worktrees = [state.worktree, state.replay && state.repoPath].filter((w) => typeof w === "string").filter((w) => existsSync(w));
  if (!worktrees.length) return log.step(`"${state.slug}" has no worktree.`);
  for (const worktree of worktrees) {
    if (!opts.force && hasChanges(worktree, { untracked: true })) {
      throw new Error(`${worktree} has changes that aren't committed. Use --force to throw them away.`);
    }
    git(config.repo.path, ["worktree", "remove", "--force", worktree]);
    log.ok(`Removed ${worktree}${worktree === state.worktree ? `. The branch ${state.branch} and the plan are still there.` : ""}`);
  }
}
