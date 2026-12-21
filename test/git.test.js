// Keel's own git work, and the text of the PR.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRepo, git, restoreFile, stagedDiff } from "../dist/git.js";
import { prBody } from "../dist/pr.js";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "keel-git-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}

test("stagedDiff: big changes, new files and odd names; lock files are listed but not shown", () => {
  const dir = repo();
  writeFileSync(join(dir, "big.txt"), `${"x".repeat(99)}\n`.repeat(20_000)); // 2 MB: more than execFile's default buffer
  writeFileSync(join(dir, "naïve name.txt"), "n\n");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "package-lock.json"), "LOCKED\n");
  const { diff, files, stat } = stagedDiff(dir, "HEAD");
  assert.deepEqual(files.sort(), ["big.txt", "naïve name.txt", "sub/package-lock.json"]);
  assert.ok(diff.length > 2_000_000);
  assert.doesNotMatch(diff, /LOCKED/);
  assert.match(stat, /package-lock\.json/);
});

test("restoreFile: puts a changed or deleted file back, and says whether it had to", () => {
  const dir = repo();
  assert.equal(restoreFile(dir, "HEAD", "a.txt"), false);
  writeFileSync(join(dir, "a.txt"), "changed\n");
  assert.equal(restoreFile(dir, "HEAD", "a.txt"), true);
  assert.equal(restoreFile(dir, "HEAD", "not-in-git.txt"), false);
  assert.equal(git(dir, ["status", "--porcelain"]), "");
});

test("checkRepo: says what to change in the config", () => {
  const dir = repo();
  assert.doesNotThrow(() => checkRepo(dir, "main"));
  assert.throws(() => checkRepo(dir, "develop"), /no branch "develop".*repo\.baseBranch.*you're on "main"/);
  assert.throws(() => checkRepo(mkdtempSync(join(tmpdir(), "keel-none-")), "main"), /isn't a git repo/);
  mkdirSync(join(dir, "packages"));
  assert.throws(() => checkRepo(join(dir, "packages"), "main"), /inside a git repo\. Run Keel from the repo's root/);
});

test("the PR says what changed and how it was checked, and fits GitHub's limit", () => {
  const facts = {
    spec: "# T\n## Summary\nAdds due dates.\n## Acceptance criteria\n1. Works.\n## Assumptions\nLocal time.\n",
    design: "# Design\nUse strings.",
    impact: "src/a.js",
    review: { verdict: "pass", summary: "ok", issues: [{ file: "a.js", severity: "minor", comment: "rename x" }] },
    rounds: 2,
    checks: ["npm run lint", "npm test"],
  };
  const body = prBody(facts);
  assert.match(body, /^Adds due dates\.\n\n## Acceptance criteria\n\n1\. Works\./);
  assert.match(body, /passed this after 2 rounds, with `npm run lint` and `npm test` passing/);
  assert.match(body, /- `a\.js`: rename x/);
  assert.match(body, /<summary>Design<\/summary>\n\n# Design\nUse strings\./);
  const long = prBody({ ...facts, impact: "x".repeat(70_000) });
  assert.ok(long.length <= 60_000);
  assert.match(long, /Use strings/, "the impact map goes before the design does");
});
