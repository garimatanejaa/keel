import { execFileSync, spawnSync } from "node:child_process";
import { DEFAULT_POLICY, launchFor, scrubbedEnv, type ShellPolicy } from "./sandbox.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Git and shell commands that Keel itself runs. Agents never get to run these. */

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function isGitRepo(cwd: string) {
  try {
    git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

/** A worktree on a fresh branch from `base`, reused if it already exists. */
export function ensureWorktree(repo: string, path: string, branch: string | null, base: string) {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const args = branch ? ["worktree", "add", "-b", branch, path, base] : ["worktree", "add", "--detach", path, base];
  git(repo, args);
}

/** Stage everything (no commit) and return the diff against base, new files included. */
export function stagedDiff(worktree: string, base: string): { diff: string; files: string[] } {
  git(worktree, ["add", "-A"]);
  const diff = git(worktree, ["diff", "--cached", base]);
  const files = git(worktree, ["diff", "--cached", "--name-only", base]).split("\n").filter(Boolean);
  return { diff, files };
}

export function changedFiles(repo: string, from: string, to: string): string[] {
  return git(repo, ["diff", "--name-only", `${from}...${to}`]).split("\n").filter(Boolean);
}

export interface CheckResult {
  command: string;
  ok: boolean;
  output: string;
}

/**
 * Run the repo's own test/lint command. The builder may have changed what that command runs, so it
 * gets the same treatment as the builder's own commands: no credentials, and the sandbox if there is one.
 * Output is trimmed to what a reviewer can read.
 */
export function runCheck(cwd: string, command: string | undefined, policy: ShellPolicy = DEFAULT_POLICY): CheckResult | null {
  if (!command) return null;
  let launch;
  try {
    launch = launchFor(cwd, command, policy);
  } catch (e) {
    return { command, ok: false, output: e instanceof Error ? e.message : String(e) };
  }
  const res = spawnSync(launch.file, launch.args, { cwd, env: scrubbedEnv(process.env, policy.passEnv), encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  return { command, ok: res.status === 0, output: output.length > 6000 ? `…${output.slice(-6000)}` : output };
}
