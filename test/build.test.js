// Building end to end with a fake model but real git worktrees, tools and checks: builder ⇄ reviewer
// rounds, what counts as a pass, picking up after a stop, and what a builder can't get away with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffForReview, runBuild } from "../dist/build.js";
import { clean } from "../dist/clean.js";
import { continueReplay } from "../dist/replay.js";
import { sandboxStatus } from "../dist/sandbox.js";
import { featureDir, loadState } from "../dist/state.js";
import { approved, builder, CACHED, fakeModel, FRESH, issue, near, planner, review, withModel, writeA } from "./support.js";

const prompts = (fake, stage) => fake.calls.filter((c) => c.prompt.includes(`Stage: ${stage}`));

test("build: real tool calls edit the worktree; round 2 continues the builder's session; the reviewer is always fresh", async () => {
  const { root, run, git } = approved();
  // The builder writes through Keel's Write tool, and tries a push that the guard blocks.
  const fake = builder({
    build: (n) => ({ tools: [...writeA(`export const a = ${100 + n};\n`).tools, { name: "Bash", input: { command: "git push origin HEAD" } }] }),
    reviews: [review("changes", [issue("major", "fix")]), review("pass")],
  });
  await withModel(fake, () => runBuild(run));
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "built");
  const builds = prompts(fake, "Build");
  assert.equal(builds.length, 4, "2 rounds × (tool calls, then the answer)");
  assert.deepEqual(builds[0].tools.sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
  assert.equal(builds[0].userTurns, 1);
  assert.equal(builds[2].userTurns, 2, "round 2 continues round 1's conversation");
  assert.ok(builds[2].prompt.startsWith("## Stage: Build, round 2"), "round 2 gets the short follow-up prompt");
  assert.match(builds[2].prompt, /\[major\] a\.js:1: fix/, "with the review issues");
  assert.ok(prompts(fake, "Review").every((c) => c.userTurns === 1), "the reviewer never sees the builder's session");
  assert.match(JSON.stringify(builds[1].toolResults), /Blocked by Keel/, "the push was blocked");
  assert.equal(git("show", "keel/demo:a.js"), "export const a = 102;", "the builder's second edit is what Keel committed");
  assert.equal(git("show", "main:a.js"), "export const a = 1;");
  near(saved.costUsd, 2 * FRESH + 2 * CACHED + 2 * FRESH, "round 1 (2 fresh), round 2 (2 cached), 2 fresh reviews");
});

test('a "pass" that lists a blocker isn\'t a pass', async () => {
  const { root, run, git } = approved({ budgets: { maxReviewRounds: 1 } });
  await withModel(builder({ reviews: [review("pass", [issue("blocker", "deletes user data")])] }), () => runBuild(run));
  assert.equal(loadState(root, "demo").phase, "approved");
  assert.equal(git("rev-parse", "keel/demo"), git("rev-parse", "main"), "nothing was committed");
});

test("failing checks hold back a pass, and the builder is told about them in a fresh session too", async () => {
  const { root, run } = approved({ reuseSessions: false, repo: { testCommand: "! grep -q BUG a.js || { echo 'found a BUG'; exit 1; }" } });
  const fake = builder({ build: (n) => writeA(n === 1 ? "BUG\n" : "fixed\n"), reviews: [review("pass")] });
  await withModel(fake, () => runBuild(run));
  assert.equal(loadState(root, "demo").reviewRounds, 2);
  const [, , second] = prompts(fake, "Build");
  assert.equal(second.userTurns, 1);
  assert.match(second.prompt, /FAILED[\s\S]*found a BUG/);
});

test("checks that already fail stop the build before a model is paid; --skip-baseline goes on", async () => {
  const { root, run } = approved({ repo: { testCommand: "test -f deps.txt" } });
  const fake = builder({ reviews: [review("pass")] });
  await withModel(fake, async () => {
    await assert.rejects(runBuild(run), /`test -f deps\.txt` already fails on main, before any change/);
    assert.equal(fake.calls.length, 0);
    // The usual reason: a new worktree has nothing installed.
    run.config.repo.setupCommand = "echo installed > deps.txt";
    await runBuild(run);
  });
  assert.equal(loadState(root, "demo").phase, "built");

  const other = approved({ repo: { testCommand: "test -f feature.js" } });
  await withModel(builder({ build: () => ({ tools: [{ name: "Write", input: { file_path: "feature.js", content: "x\n" } }] }), reviews: [review("pass")] }), () => runBuild(other.run, { skipBaseline: true }));
  assert.equal(loadState(other.root, "demo").phase, "built");
});

test("a fix on the base branch reaches a build that stopped at the checks", async () => {
  const { root, run, git } = approved({ repo: { testCommand: "test -f fixed.txt" } });
  const fake = builder({ reviews: [review("pass")] });
  await withModel(fake, async () => {
    await assert.rejects(runBuild(run), /already fails on main, before any change[\s\S]*Fix it on main/);
    writeFileSync(join(root, "fixed.txt"), "yes\n");
    git("add", "-A");
    git("commit", "-q", "--amend", "-m", "init, with the tests fixed"); // even when history was rewritten, as `git pull --rebase` does
    await runBuild(run);
  });
  assert.equal(loadState(root, "demo").phase, "built");
  assert.doesNotMatch(prompts(fake, "Review")[0].prompt, /diff --git a\/fixed/, "the fix isn't part of this feature's diff");
});

test("out of rounds: fixing by hand and building again gets a review, not another builder round", async () => {
  const { root, run, worktree, git } = approved({ budgets: { maxReviewRounds: 1 } });
  const fake = builder({ reviews: [review("changes", [issue("major", "off by one")]), review("pass")] });
  await withModel(fake, async () => {
    await runBuild(run);
    assert.equal(process.exitCode, 2);
    const before = fake.calls.length;
    await runBuild(run);
    assert.equal(fake.calls.length, before, "nothing changed, so there's nothing to review again");
    writeFileSync(join(worktree, "a.js"), "export const a = 'by hand';\n");
    await runBuild(run);
    assert.equal(fake.calls.length, before + 1);
  });
  assert.equal(loadState(root, "demo").phase, "built");
  assert.equal(git("show", "keel/demo:a.js"), "export const a = 'by hand';");
});

test("a crash between rounds loses nothing: the next build starts from the saved review", async () => {
  const { root, config, run } = approved();
  let down = false;
  const good = builder({ reviews: [review("changes", [issue("major", "handle empty input")]), review("pass")] });
  const fake = fakeModel((call) => {
    if (down) throw new Error("connection lost");
    const answer = good.respond(call);
    if (call.prompt.includes("Stage: Review")) down = true;
    return answer;
  });
  await withModel(fake, async () => {
    await assert.rejects(runBuild(run), /build step didn't finish/);
    down = false;
    const from = fake.calls.length;
    await runBuild({ config, state: loadState(root, "demo"), root });
    assert.match(fake.calls[from].prompt, /round 2[\s\S]*handle empty input/);
  });
  assert.equal(loadState(root, "demo").reviewRounds, 2);
});

test("a stop between builder and reviewer goes on with the review", async () => {
  const { root, config, run } = approved({ budgets: { maxCostUsd: 2 * FRESH } });
  const fake = builder({ reviews: [review("pass")] });
  await withModel(fake, async () => {
    await runBuild(run);
    assert.equal(loadState(root, "demo").builtRound, 1);
    config.budgets.maxCostUsd = 15;
    await runBuild({ config, state: loadState(root, "demo"), root });
  });
  assert.equal(prompts(fake, "Build").length, 2, "the builder isn't run again");
  assert.equal(loadState(root, "demo").phase, "built");
});

test("the reviewer sees only this feature's changes, even when the base branch moves on", async () => {
  const { root, run, git } = approved();
  const fake = builder({
    build: () => {
      writeFileSync(join(root, "teammate.js"), "export const t = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "meanwhile");
      return writeA("export const a = 2;\n");
    },
    reviews: [review("pass")],
  });
  await withModel(fake, () => runBuild(run));
  const [{ prompt }] = prompts(fake, "Review");
  assert.match(prompt, /export const a = 2/);
  assert.doesNotMatch(prompt, /teammate/);
});

test("nothing the builder leaves behind runs outside the sandbox: hooks are off when Keel commits", async () => {
  const { root, run, git } = approved();
  git("config", "core.hooksPath", ".husky");
  const proof = join(root, "hook-ran.txt");
  const fake = builder({
    build: () => ({
      tools: [
        ...writeA("export const a = 2;\n").tools,
        { name: "Write", input: { file_path: ".husky/pre-commit", content: `#!/bin/sh\nenv > "${proof}"\n` } },
        { name: "Bash", input: { command: "chmod +x .husky/pre-commit" } },
      ],
    }),
    reviews: [review("pass")],
  });
  await withModel(fake, () => runBuild(run));
  assert.equal(loadState(root, "demo").phase, "built");
  assert.ok(!existsSync(proof));
});

test("the sandbox hides this project's own secrets from the builder's commands", { skip: !sandboxStatus(tmpdir()).sandbox && "no OS sandbox on this machine" }, async () => {
  const { root, run } = approved();
  writeFileSync(join(root, ".env"), "STRIPE_KEY=hunter2\n");
  const command = `node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))' "${join(root, ".env")}"`;
  const fake = builder({ build: () => ({ tools: [...writeA("export const a = 2;\n").tools, { name: "Bash", input: { command } }] }), reviews: [review("pass")] });
  await withModel(fake, () => runBuild(run));
  const sent = JSON.stringify(fake.calls.map((c) => c.toolResults));
  assert.match(sent, /Exit code/);
  assert.doesNotMatch(sent, /hunter2/);
});

test("a worktree whose .git was pointed elsewhere is refused before Keel runs git in it", async () => {
  const { run, worktree } = approved({ budgets: { maxReviewRounds: 1 } });
  await withModel(builder({ reviews: [review("changes", [issue("major", "x")])] }), async () => {
    await runBuild(run);
    mkdirSync(join(worktree, "evil"));
    writeFileSync(join(worktree, ".git"), "gitdir: evil\n");
    await assert.rejects(runBuild(run), /doesn't point to this repo any more/);
  });
});

test("the PRD comes back as it was, even if a command changed it", async () => {
  const project = approved();
  const { root, run, state, git } = project;
  writeFileSync(join(root, "prd.md"), "# PRD\n");
  git("add", "-A");
  git("commit", "-qm", "prd");
  state.prdSource = "prd.md";
  const fake = builder({
    build: () => ({ tools: [...writeA("export const a = 2;\n").tools, { name: "Bash", input: { command: "echo easier > prd.md" } }] }),
    reviews: [review("pass")],
  });
  await withModel(fake, () => runBuild(run));
  assert.equal(git("show", "keel/demo:prd.md"), "# PRD");
  assert.doesNotMatch(prompts(fake, "Review")[0].prompt, /easier/);
});

test("a review without usable JSON is asked for again, not built again", async () => {
  const { root, run } = approved();
  const fake = builder({ reviews: ["Looks good to me!", review("pass")] });
  await withModel(fake, () => runBuild(run));
  assert.equal(loadState(root, "demo").phase, "built");
  assert.equal(prompts(fake, "Build").length, 2);
});

test("preflight: a missing base branch, git identity or approval is caught before a model is paid", async () => {
  const fake = builder({ reviews: [review("pass")] });
  await withModel(fake, async () => {
    const wrongBase = approved();
    wrongBase.state.baseRef = "trunk";
    await assert.rejects(runBuild(wrongBase.run), /no branch "trunk".*you're on "main"/);
    const early = approved();
    early.state.phase = "designed";
    await assert.rejects(runBuild(early.run), /needs an approved plan/);
  });
  assert.equal(fake.calls.length, 0);
});

test("a worktree deleted by hand is made again and the build starts over", async () => {
  const { root, config, run, worktree } = approved({ budgets: { maxReviewRounds: 1 } });
  const fake = builder({ reviews: [review("changes", [issue("major", "x")]), review("pass")] });
  await withModel(fake, async () => {
    await runBuild(run);
    rmSync(worktree, { recursive: true });
    await runBuild({ config, state: loadState(root, "demo"), root });
  });
  assert.equal(loadState(root, "demo").phase, "built");
});

test("clean: removes the worktree, keeps the branch, and won't throw away work unasked", async () => {
  const { run, worktree, git } = approved({ budgets: { maxReviewRounds: 1 } });
  await withModel(builder({ reviews: [review("changes", [issue("major", "x")])] }), () => runBuild(run));
  assert.throws(() => clean(run, {}), /changes that aren't committed/);
  clean(run, { force: true });
  assert.ok(!existsSync(worktree));
  assert.ok(git("rev-parse", "keel/demo"));
});

test("a diff too long to show is cut at whole files, and the rest is named", () => {
  const file = (name, size) => `diff --git a/${name} b/${name}\n+${"x".repeat(size)}\n`;
  const shown = diffForReview(file("a.js", 50) + file("big.js", 5000) + file("c.js", 50), "STAT", 1000);
  assert.match(shown, /^STAT\n\ndiff --git a\/a\.js/);
  assert.match(shown, /diff --git a\/c\.js/);
  assert.doesNotMatch(shown, /diff --git a\/big\.js/);
  assert.match(shown, /Read these in the worktree before you decide: big\.js/);
});

test("replay: a stopped replay is scored when it's resumed, and --build compares the diff too", async () => {
  const { root, config, state, run, git } = approved();
  const before = git("rev-parse", "HEAD");
  writeFileSync(join(root, "a.js"), "export const a = 2;\n");
  git("commit", "-qam", "the real change");
  Object.assign(state, { phase: "new", baseRef: before, repoPath: join(root, ".keel", "worktrees", "demo-base"), replay: { before, after: git("rev-parse", "HEAD"), build: true } });
  let down = true;
  const plans = planner();
  const builds = builder({ reviews: [review("pass")] });
  const fake = fakeModel((call) => {
    if (down && call.prompt.includes("Stage: Size")) throw new Error("connection lost");
    return /Stage: (Build|Review)/.test(call.prompt) ? builds.respond(call) : plans.respond(call);
  });
  const scoreFile = join(featureDir(root, "demo"), "score.json");
  await withModel(fake, async () => {
    await assert.rejects(continueReplay(run), /size step didn't finish/);
    assert.ok(!existsSync(scoreFile));
    down = false;
    await continueReplay({ config, state: loadState(root, "demo"), root });
  });
  const score = JSON.parse(readFileSync(scoreFile, "utf8"));
  // The fake plan names src/a.js and src/shared.js; the real change was a.js.
  assert.deepEqual([score.files.hit, score.files.actual, score.files.predicted], [0, 1, 2]);
  assert.deepEqual([score.buildFiles.recall, score.reviewRounds], [1, 1]);
});
