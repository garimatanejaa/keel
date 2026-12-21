// A throwaway copy of examples/todo-cli to run Keel on: a git repo with the PRD in docs/, a folder as
// its `origin`, and a stand-in for `gh` that keeps the PR's text instead of sending it anywhere.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KEEL = fileURLToPath(new URL("..", import.meta.url));
export const CLI = join(KEEL, "dist", "cli.js");
export const MODEL = "anthropic:scripted";

export function makeProject() {
  const base = mkdtempSync(join(tmpdir(), "keel-demo-"));
  const [dir, origin, bin, prFile] = ["todo-cli", "origin.git", "bin", "pull-request.md"].map((name) => join(base, name));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  cpSync(join(KEEL, "examples", "todo-cli"), dir, { recursive: true });
  mkdirSync(join(dir, "docs"));
  cpSync(join(KEEL, "examples", "prds", "due-dates.md"), join(dir, "docs", "due-dates.md"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Demo");
  git("config", "user.email", "demo@example.invalid");
  git("remote", "add", "origin", origin);
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-qm", message);
    git("push", "-q", "-u", "origin", "main");
  };
  commit("todo-cli");

  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in\n  "auth status") exit 0 ;;\n  "pr create") cat > "${prFile}"; echo "https://github.example.invalid/you/todo-cli/pull/1" ;;\n  *) exit 1 ;;\nesac\n`);
  chmodSync(join(bin, "gh"), 0o755);

  /** Everything `keel` needs in its environment, and nothing that belongs to whoever runs this. */
  const env = (modelUrl) => {
    const { NODE_TEST_CONTEXT: _inTest, KEEL_MODEL: _model, ...rest } = process.env;
    return { ...rest, PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: "scripted-model-needs-no-key", ANTHROPIC_BASE_URL: modelUrl, KEEL_NO_UPDATE_CHECK: "1" };
  };
  /** Point keel.config.json at the scripted model, which is free. */
  const useScriptedModel = (changes = {}) => {
    const file = join(dir, "keel.config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, `${JSON.stringify({ ...config, model: MODEL, pricing: { [MODEL]: { input: 0, output: 0, cacheRead: 0 } }, ...changes }, null, 2)}\n`);
    commit("keel init");
  };
  return { base, dir, origin, prFile, git, env, useScriptedModel };
}
