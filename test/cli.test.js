// The CLI itself, on a throwaway git repo. No model calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const { FORCE_COLOR: _force, ...parentEnv } = process.env; // the test runner sets FORCE_COLOR; NO_COLOR would clash with it
const { ANTHROPIC_API_KEY: _a, OPENAI_API_KEY: _o, GOOGLE_GENERATIVE_AI_API_KEY: _g, GEMINI_API_KEY: _ge, KEEL_MODEL: _m, ...noKeys } = parentEnv;
const env = { ...noKeys, NO_COLOR: "1", KEEL_NO_UPDATE_CHECK: "1", ANTHROPIC_API_KEY: "not-used" };
const keel = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "keel-cli-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "echo ok" } }));
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

test("--version matches package.json", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(keel(tmpdir(), "--version").stdout.trim(), version);
});

test("init writes config and conventions, ignores .keel, and never overwrites", () => {
  const dir = repo();
  assert.equal(keel(dir, "init").status, 0);
  const config = JSON.parse(readFileSync(join(dir, "keel.config.json"), "utf8"));
  assert.equal(config.repo.testCommand, "npm test");
  assert.equal(config.model, "anthropic:claude-sonnet-5-5");
  assert.deepEqual(config.mcpServers, {});
  assert.ok(existsSync(join(dir, "conventions.md")));
  assert.match(readFileSync(join(dir, ".gitignore"), "utf8"), /^\.keel\/$/m);
  assert.match(keel(dir, "init").stdout, /already exists/);
});

test("commands explain what's missing instead of crashing", () => {
  const dir = repo();
  assert.match(keel(dir, "plan", "nope.md").stderr, /keel init/);
  keel(dir, "init");
  assert.match(keel(dir, "plan", "nope.md").stderr, /No such file/);
  assert.match(keel(dir, "build").stderr, /No features yet/);
  assert.match(keel(dir, "approve", "deploy").stderr, /Unknown gate/);
  assert.match(keel(dir, "status").stdout, /No features yet/);
  writeFileSync(join(dir, "prd.md"), "# PRD\n");
  assert.match(keel(dir, "plan", "prd.md", "--model", "llama").stderr, /<provider>:<model>/);
  // A missing API key stops the run before a feature is created.
  const openai = keel(dir, "plan", "prd.md", "--model", "openai:gpt-6.2-sol");
  assert.match(openai.stderr, /No API key for openai\. Set OPENAI_API_KEY/);
  assert.ok(!existsSync(join(dir, ".keel", "prd")));
});
