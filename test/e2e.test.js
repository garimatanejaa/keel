// The whole thing: the real `keel` command, from a PRD to a pull request, on a copy of examples/todo-cli.
// The model is a local server with scripted answers (demo/); git, the tools, the sandbox, the repo's
// tests and the HTTP calls are real. `npm run demo` runs the same script for people to watch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWERS, dueDates } from "../demo/due-dates.mjs";
import { CLI, makeProject } from "../demo/project.mjs";
import { startScriptedModel } from "../demo/scripted-model.mjs";
import { PNG, startFigma, TOKEN } from "./figma.fixture.mjs";

test("PRD → questions → plan → gate → build ⇄ review → PR", async () => {
  const model = await startScriptedModel(dueDates);
  const project = makeProject();
  const { dir, git } = project;
  const keel = (...args) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { ...project.env(model.url), NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => done({ code, out }));
    });
  const ok = async (...args) => {
    const { code, out } = await keel(...args);
    assert.equal(code, 0, `keel ${args.join(" ")}\n${out}`);
    return out;
  };
  const state = () => JSON.parse(readFileSync(join(dir, ".keel", "due-dates", "state.json"), "utf8"));

  try {
    await ok("init");
    project.useScriptedModel();

    assert.match(await ok("plan", "docs/due-dates.md"), /2 question\(s\) about the PRD/);
    assert.equal(state().phase, "questions");
    assert.match(await ok("answer", "--text", ANSWERS), /Design adds 1 file\(s\) to the impact map: README\.md[\s\S]*Plan ready/);
    for (const file of ["spec.md", "impact-map.md", "impact-map.json", "sizing.md", "design.md"]) assert.ok(existsSync(join(dir, ".keel", "due-dates", file)), file);

    const early = await keel("build");
    assert.equal(early.code, 1);
    assert.match(early.out, /Build needs an approved plan/);
    assert.equal(git("branch", "--list", "keel/*"), "", "nothing is touched before the gate");

    await ok("approve", "plan");
    const build = await ok("build");
    assert.match(build, /checks pass on main before any change/);
    assert.match(build, /blocked: Keel commits once the reviewer passes/);
    assert.match(build, /changes requested: Impossible dates are accepted/);
    assert.match(build, /after 2 round\(s\)/);

    // One commit on the feature branch, by the person, with the plan's files and nothing else.
    assert.equal(git("rev-list", "--count", "main..keel/due-dates"), "1");
    assert.equal(git("log", "-1", "--format=%an %s", "keel/due-dates"), "Demo feat: Due dates for todos");
    const changed = git("diff", "--name-only", "main...keel/due-dates").split("\n");
    const planned = JSON.parse(readFileSync(join(dir, ".keel", "due-dates", "impact-map.json"), "utf8")).services.flatMap((s) => s.changes.map((c) => c.file));
    assert.deepEqual(changed.sort(), planned.sort());

    // What it built works, including the bug the reviewer caught.
    const worktree = join(dir, ".keel", "worktrees", "due-dates");
    const todo = (...args) => execFileSync(process.execPath, ["src/cli.js", ...args], { cwd: worktree, encoding: "utf8", env: { ...process.env, TODO_FILE: join(project.base, "todos.json") }, stdio: "pipe" });
    todo("add", "taxes", "--due", "2020-01-31");
    assert.match(todo("overdue"), /taxes {2}due 2020-01-31 \(overdue\)/);
    assert.throws(() => todo("add", "never", "--due", "2026-02-30"), /isn't a date/);

    // The PR: pushed to origin, with the plan in its text.
    assert.match(await ok("pr"), /PR opened: https:\/\/github\.example\.invalid/);
    assert.equal(execFileSync("git", ["rev-parse", "keel/due-dates"], { cwd: project.origin, encoding: "utf8" }).trim(), git("rev-parse", "keel/due-dates"));
    assert.match(readFileSync(project.prFile, "utf8"), /## Acceptance criteria[\s\S]*passed this after 2 rounds, with `npm test` passing[\s\S]*<summary>Design<\/summary>/);
    assert.equal(state().phase, "pr-open");

    assert.match(await ok("status"), /due-dates +pr-open/);
    assert.match(await ok("cost"), /review-2/);
    await ok("clean");
    assert.ok(!existsSync(worktree));

    // Prompts really are laid out for the cache: planning re-sends mostly what an earlier request already sent.
    const plan = state().runs.filter((r) => ["spec", "map", "size", "design"].includes(r.step));
    for (const r of plan) assert.ok(r.cacheRead / (r.cacheRead + r.cacheWrite) > 0.6, `${r.step}: ${r.cacheRead} of ${r.cacheRead + r.cacheWrite}`);
    // The reviewer starts from nothing the builder said.
    const reviews = model.requests.filter((r) => r.prompt.includes("## Stage: Review."));
    assert.ok(reviews.every((r) => !JSON.stringify(r.body.messages).includes("I left committing to Keel")));
  } finally {
    await model.close();
  }
});

test("a wrong setup is reported in one line, with an exit code scripts can use", async () => {
  const model = await startScriptedModel(() => ({ status: 401, message: "invalid x-api-key" }));
  const project = makeProject();
  const keel = (...args) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: project.dir, env: { ...project.env(model.url), NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => done({ code, err: err.trim() }));
    });
  try {
    await keel("init");
    const refused = await keel("plan", "docs/due-dates.md");
    assert.equal(refused.code, 1);
    assert.equal(refused.err, "✗ The questions step didn't finish: invalid x-api-key. Run `keel resume due-dates` to carry on.");
    writeFileSync(join(project.dir, "keel.config.json"), '{ "repo": { "baseBranch": "trunk" } }');
    assert.match((await keel("plan", "docs/due-dates.md", "--name", "again")).err, /There's no branch "trunk"/);
  } finally {
    await model.close();
  }
});

test("a Figma link instead of a PRD: Keel reads the design, writes the PRD and stops for the person to check it", async () => {
  const figma = await startFigma();
  const model = await startScriptedModel(({ prompt }) => (prompt.includes("Stage: Understand (PRD)") ? "# Sign in with email\n\n## What changes\nPeople can sign in." : '```json\n{ "questions": [{ "question": "What happens on a wrong password?", "why": "The design shows no error" }] }\n```'));
  const project = makeProject();
  const { dir } = project;
  const keel = (args, env = {}) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { ...project.env(model.url), NO_COLOR: "1", FIGMA_API_URL: figma.url, FIGMA_TOKEN: TOKEN, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => done({ code, out }));
    });
  const link = "https://www.figma.com/design/KEY1/Shop-app?node-id=1-2&t=x";
  const at = (...path) => join(dir, ".keel", "login", ...path);
  try {
    await keel(["init"]);
    project.useScriptedModel();

    // Without a token nothing is created, so the same command works once there is one.
    const noToken = await keel(["plan", link], { FIGMA_TOKEN: "" });
    assert.equal(noToken.code, 1);
    assert.match(noToken.out, /needs a Figma token/);
    assert.ok(!existsSync(join(dir, ".keel", "login")));
    assert.equal(model.requests.length, 0);

    const { code, out } = await keel(["plan", link]);
    assert.equal(code, 0, out);
    assert.match(out, /Feature login[\s\S]*1 screen\(s\): Login[\s\S]*wrote the PRD[\s\S]*2 question\(s\)[\s\S]*1\. Keel wrote the PRD from your design[\s\S]*2\. What happens on a wrong password/);
    assert.match(readFileSync(at("prd.md"), "utf8"), /^# Sign in with email/);
    assert.deepEqual(readFileSync(at("screens", "1-login.png")), PNG);
    assert.match(readFileSync(at("screens.md"), "utf8"), /"Welcome back"/);
    assert.ok(!`${out}${readFileSync(at("run.log"), "utf8")}${readFileSync(at("state.json"), "utf8")}`.includes(TOKEN));
    assert.equal(JSON.parse(readFileSync(at("state.json"), "utf8")).title, "Sign in with email");
    const picture = model.requests[0].body.messages[0].content.find((p) => p.type === "image");
    assert.equal(picture.source.data, PNG.toString("base64"));

    // The name is taken: with --name, that's found out before using up one of Figma's reads.
    const reads = figma.requests.length;
    assert.match((await keel(["plan", link, "--name", "login"])).out, /already exists/);
    assert.equal(figma.requests.length, reads);

    // A screenshot works the same, with no Figma at all. So does a PRD with its design beside it.
    writeFileSync(join(dir, "Sign up.png"), PNG);
    assert.match((await keel(["plan", "Sign up.png"], { FIGMA_TOKEN: "" })).out, /Feature sign-up[\s\S]*wrote the PRD/);
    const both = await keel(["plan", "docs/due-dates.md", "Sign up.png"]);
    assert.match(both.out, /Feature due-dates[\s\S]*1 screen\(s\)[\s\S]*1 question\(s\)/);
    assert.ok(!both.out.includes("wrote the PRD"), "a PRD the person gave is used as it is");
  } finally {
    await model.close();
    await figma.close();
  }
});
