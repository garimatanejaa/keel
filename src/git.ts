import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { excerpt, execute } from "./exec.js";
import { inside } from "./paths.js";
import { DEFAULT_POLICY, type ShellPolicy } from "./sandbox.js";

/**
 * Git and check commands that Keel itself runs. Agents never get to run these.
 *
 * Keel's own git runs outside the sandbox with the person's credentials, in a folder a builder has
 * been editing. So nothing in that folder may run code through git: hooks are off (a repo can keep
 * them in `.husky/`, which the builder can edit) and so is the fsmonitor setting. What a pre-commit
 * hook would check, the lint and test commands have already checked, inside the sandbox.
 */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

export function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", [...SAFE, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024 }).trim();
  } catch (e) {
    const stderr = String((e as { stderr?: string }).stderr ?? "").trim();
    throw new Error(`git ${args[0]} failed: ${stderr || (e instanceof Error ? e.message : String(e))}`);
  }
}

function succeeds(cwd: string, args: string[]) {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

const lines = (nulSeparated: string) => nulSeparated.split("\0").filter(Boolean);

export const isGitRepo = (cwd: string) => succeeds(cwd, ["rev-parse", "--is-inside-work-tree"]);
export const commitOf = (cwd: string, ref: string) => git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);

/** The branch checked out in `cwd`, or null when it's a detached HEAD. */
export function currentBranch(cwd: string): string | null {
  try {
    return git(cwd, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    return null;
  }
}

/** Find out now, not after paying for a build, that the branch to start from or the name to commit as is missing. */
export function checkRepo(repo: string, baseRef: string) {
  if (!isGitRepo(repo)) throw new Error(`${repo} isn't a git repo. Set repo.path in keel.config.json.`);
  if (git(repo, ["rev-parse", "--show-prefix"])) {
    throw new Error(`${repo} is a folder inside a git repo. Run Keel from the repo's root (${git(repo, ["rev-parse", "--show-toplevel"])}); repo.testCommand can still name one package.`);
  }
  if (!succeeds(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`])) {
    throw new Error(`There's no branch "${baseRef}" in ${repo}. Set repo.baseBranch in keel.config.json${currentBranch(repo) ? ` (you're on "${currentBranch(repo)}")` : ""}.`);
  }
}

export function checkIdentity(repo: string) {
  if (succeeds(repo, ["var", "GIT_COMMITTER_IDENT"])) return;
  throw new Error('Git doesn\'t know who to commit as. Set it first: git config user.name "Your Name" && git config user.email you@example.com');
}

export const hasChanges = (cwd: string, opts: { untracked?: boolean } = {}) =>
  git(cwd, ["status", "--porcelain", `--untracked-files=${opts.untracked ? "normal" : "no"}`]) !== "";

/** A worktree on a branch from `base` (or detached, without a branch), reused if it already exists. Returns true if it's new. */
export function ensureWorktree(repo: string, path: string, branch: string | null, base: string): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  git(repo, ["worktree", "prune"]); // forget a worktree whose folder was deleted by hand
  if (!branch) git(repo, ["worktree", "add", "--detach", path, base]);
  else if (succeeds(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) git(repo, ["worktree", "add", path, branch]);
  else git(repo, ["worktree", "add", "-b", branch, path, base]);
  return true;
}

/** Move a worktree to where `ref` is now, if it's still exactly at `from` with no changes. Otherwise it has work of its own, and stays. */
export function moveUnstarted(worktree: string, from: string, ref: string) {
  if (commitOf(worktree, "HEAD") === from && !hasChanges(worktree)) git(worktree, ["reset", "--hard", "--quiet", commitOf(worktree, ref)]);
}

/**
 * Check a worktree still belongs to `repo` before running git in it. Its `.git` is a one-line file
 * inside the folder the builder works in; pointed elsewhere, it would hand Keel's git someone else's config.
 */
export function assertWorktree(repo: string, worktree: string, branch: string) {
  const file = join(worktree, ".git");
  const target = existsSync(file) ? readFileSync(file, "utf8").match(/^gitdir: (.+)$/m)?.[1] : undefined;
  const common = realpathSync(resolve(repo, git(repo, ["rev-parse", "--git-common-dir"])));
  if (!target || !inside(join(common, "worktrees"), resolve(worktree, target))) {
    throw new Error(`${file} doesn't point to this repo any more, so Keel won't run git there. Delete ${worktree} and run \`keel build\` again.`);
  }
  if (currentBranch(worktree) !== branch) throw new Error(`${worktree} isn't on ${branch} any more. Switch it back, then run \`keel build\` again.`);
}

/** Generated files a reviewer shouldn't read line by line. They're still listed, and still committed. */
const GENERATED = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock", "composer.lock", "Gemfile.lock"];

/** Stage everything (no commit) and return the diff against `base`, new files included. */
export function stagedDiff(worktree: string, base: string): { diff: string; files: string[]; stat: string } {
  git(worktree, ["add", "-A"]);
  const plain = ["diff", "--cached", "--no-ext-diff", "--no-textconv"];
  return {
    diff: git(worktree, [...plain, base, "--", ".", ...GENERATED.map((f) => `:(exclude,glob)**/${f}`)]),
    stat: git(worktree, [...plain, "--stat=200", base]),
    files: lines(git(worktree, [...plain, "--name-only", "-z", base])),
  };
}

/** Put one file back the way it is in `base`. Returns true if it had been changed. */
export function restoreFile(worktree: string, base: string, file: string): boolean {
  const known = succeeds(worktree, ["cat-file", "-e", `${base}:${file}`]);
  if (!known || succeeds(worktree, ["diff", "--quiet", base, "--", file])) return false;
  git(worktree, ["checkout", base, "--", file]);
  return true;
}

export function changedFiles(repo: string, from: string, to: string): string[] {
  return lines(git(repo, ["diff", "--name-only", "-z", `${from}...${to}`]));
}

export interface CheckResult {
  command: string;
  ok: boolean;
  output: string;
}

const CHECK_TIMEOUT_MIN = 15;

/**
 * Run the repo's own setup, test or lint command. The builder may have changed what that command
 * runs, so it gets the same treatment as the builder's own commands: no credentials, and the sandbox
 * if there is one. Output is trimmed to what a reviewer can read.
 */
export async function runCheck(cwd: string, command: string | undefined, policy: ShellPolicy = DEFAULT_POLICY): Promise<CheckResult | null> {
  if (!command) return null;
  const { code, timedOut, output } = await execute(cwd, command, CHECK_TIMEOUT_MIN * 60_000, policy);
  return { command, ok: code === 0, output: `${timedOut ? `Timed out after ${CHECK_TIMEOUT_MIN} minutes.\n` : ""}${excerpt(output, 6000)}` };
}
