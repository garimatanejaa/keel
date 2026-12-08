// The planning pipeline end to end with a fake agent: stage order, session reuse, cost accounting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setQueryForTests } from "../dist/agent.js";
import { runPlan } from "../dist/pipeline.js";
import { createFeature, featureDir, loadState } from "../dist/state.js";

process.env.NO_COLOR = "1";

const MAP = {
  summary: "s",
  services: [{ name: "src", changes: [{ file: "src/a.js", kind: "modify", reason: "r" }] }],
};

/** A fake SDK: answers by stage, and keeps cumulative totals per session like the real one. */
function fakeAgent({ resumable = true } = {}) {
  const calls = [];
  const totals = {}; // session id -> cumulative usage
  const fake = ({ prompt, options }) => {
    calls.push({ prompt, options });
    const resumed = Boolean(options.resume);
    if (resumed && !resumable) throw new Error("No conversation found with session ID: " + options.resume);
    const id = resumed && !options.forkSession ? options.resume : randomUUID();
    const before = resumed ? totals[options.resume] : { cost: 0, input: 0, read: 0, write: 0, out: 0 };
    // A resumed stage re-reads nothing: most of its input comes from the cache.
    const now = { cost: 0.1, input: resumed ? 50 : 500, read: resumed ? 900 : 0, write: 100, out: 20 };
    const t = (totals[id] = {
      cost: before.cost + now.cost, input: before.input + now.input, read: before.read + now.read,
      write: before.write + now.write, out: before.out + now.out,
    });
    const text = prompt.includes("Stage: Understand (questions)")
      ? '```json\n{ "questions": [] }\n```'
      : prompt.includes("Stage: Map")
        ? "## Impact\nsrc/a.js\n\n```json\n" + JSON.stringify(MAP) + "\n```"
        : prompt.includes("Stage: Design")
          ? "# Design\nok\n\n```json\n" + JSON.stringify({ files: [{ file: "src/a.js", kind: "modify", reason: "r" }, { file: "src/shared.js", kind: "modify", reason: "generalise a helper" }] }) + "\n```"
          : "# Output\nok";
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: id };
      yield {
        type: "result", subtype: "success", session_id: id, result: text, num_turns: 3, total_cost_usd: t.cost,
        modelUsage: { m: { inputTokens: t.input, outputTokens: t.out, cacheReadInputTokens: t.read, cacheCreationInputTokens: t.write, costUSD: t.cost } },
      };
    })();
  };
  return { fake, calls };
}

function setup(reuseSessions = true) {
  const root = mkdtempSync(join(tmpdir(), "keel-pipe-"));
  const config = {
    root, conventions: "conventions.md", mcpServers: {}, cache: { reuseSessions },
    repo: { path: root, baseBranch: "main" },
    budgets: { maxTurnsPerStage: 40, maxBuildTurns: 120, maxReviewRounds: 3, maxCostUsd: 15 },
  };
  const state = createFeature(root, "demo", { repoPath: root, baseRef: "main", nonInteractive: true });
  writeFileSync(join(featureDir(root, "demo"), "prd.md"), "# Demo\nDo a thing.\n");
  return { root, config, state };
}

test("planning chains sessions: each stage forks the previous one", async () => {
  const { root, config, state } = setup();
  const { fake, calls } = fakeAgent();
  setQueryForTests(fake);
  try {
    await runPlan(config, state, root);
  } finally {
    setQueryForTests(null);
  }
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "designed");
  assert.equal(calls.length, 5, "questions, spec, map, size, design");
  assert.equal(calls[0].options.resume, undefined);
  const ids = ["questions", "spec", "map", "size"].map((k) => saved.sessions[k]);
  calls.slice(1).forEach((call, i) => {
    assert.equal(call.options.resume, ids[i], `stage ${i + 2} resumes the stage before it`);
    assert.equal(call.options.forkSession, true);
  });
  // The system prompt never changes, so the cache can reuse it.
  assert.equal(new Set(calls.map((c) => c.options.systemPrompt)).size, 1);
  // Shared material comes first in every prompt.
  for (const c of calls) assert.ok(c.prompt.startsWith("<prd>"), "prompt starts with the PRD");
});

test("cost: resumed sessions are charged only what they added", async () => {
  const { root, config, state } = setup();
  const { fake } = fakeAgent();
  setQueryForTests(fake);
  try {
    await runPlan(config, state, root);
  } finally {
    setQueryForTests(null);
  }
  const saved = loadState(root, "demo");
  // 5 stages at $0.10 each. The SDK reports cumulative totals that grow along the chain; summing
  // those would give $1.50.
  assert.equal(saved.costUsd, 0.5);
  assert.deepEqual(saved.usage, { costUsd: 0.5, input: 700, output: 100, cacheRead: 3600, cacheWrite: 500 });
  assert.equal(saved.runs.length, 5);
  assert.deepEqual(saved.runs.map((r) => r.resumed), [false, true, true, true, true]);
});

test("reuseSessions: false gives every stage a fresh session", async () => {
  const { root, config, state } = setup(false);
  const { fake, calls } = fakeAgent();
  setQueryForTests(fake);
  try {
    await runPlan(config, state, root);
  } finally {
    setQueryForTests(null);
  }
  assert.ok(calls.every((c) => c.options.resume === undefined));
  assert.equal(loadState(root, "demo").costUsd, 0.5);
});

test("a session that can't be resumed falls back to a fresh one", async () => {
  const { root, config, state } = setup();
  const { fake, calls } = fakeAgent({ resumable: false });
  setQueryForTests(fake);
  try {
    await runPlan(config, state, root);
  } finally {
    setQueryForTests(null);
  }
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "designed");
  // 1 fresh + 4 × (failed resume, fresh retry)
  assert.equal(calls.length, 9);
  assert.equal(saved.costUsd, 0.5);
  assert.ok(readFileSync(join(featureDir(root, "demo"), "design.md"), "utf8").includes("ok"));
});

test("build: round 2 continues the builder's session with a short prompt; the reviewer is always fresh", async () => {
  const { execFileSync } = await import("node:child_process");
  const { runBuild } = await import("../dist/pipeline.js");
  const { root, config, state } = setup();
  const g = (...a) => execFileSync("git", a, { cwd: root, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  writeFileSync(join(root, ".gitignore"), ".keel/\n");
  writeFileSync(join(root, "a.js"), "export const a = 1;\n");
  g("add", "-A");
  g("commit", "-qm", "init");
  for (const f of ["spec.md", "impact-map.md", "design.md"]) writeFileSync(join(featureDir(root, "demo"), f), `# ${f}\n`);
  Object.assign(state, { phase: "approved" });

  const calls = [];
  let reviews = 0;
  let n = 0;
  const totals = {};
  setQueryForTests(({ prompt, options }) => {
    calls.push({ prompt, options });
    const id = options.resume && !options.forkSession ? options.resume : `s${++n}`;
    const prev = options.resume ? totals[options.resume] ?? 0 : 0;
    totals[id] = prev + 0.1;
    let text = "done";
    if (prompt.includes("Stage: Build")) writeFileSync(join(options.cwd, "a.js"), `export const a = ${100 + calls.length};\n`);
    if (prompt.includes("Stage: Review")) {
      reviews++;
      const verdict = reviews === 1 ? "changes" : "pass";
      text = "```json\n" + JSON.stringify({ verdict, summary: verdict, issues: reviews === 1 ? [{ file: "a.js", severity: "major", comment: "fix" }] : [] }) + "\n```";
    }
    return (async function* () {
      yield { type: "result", subtype: "success", session_id: id, result: text, num_turns: 2, total_cost_usd: totals[id], modelUsage: {} };
    })();
  });
  try {
    await runBuild(config, state, root);
  } finally {
    setQueryForTests(null);
  }
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "built");
  const builds = calls.filter((c) => c.prompt.includes("Stage: Build"));
  const reviewsCalls = calls.filter((c) => c.prompt.includes("Stage: Review"));
  assert.equal(builds.length, 2);
  assert.equal(builds[0].options.resume, undefined);
  assert.equal(builds[1].options.resume, saved.sessions.build, "round 2 continues round 1's session");
  assert.equal(builds[1].options.forkSession, false);
  assert.ok(builds[1].prompt.startsWith("## Stage: Build, round 2"), "round 2 gets the short follow-up prompt");
  assert.ok(builds[1].prompt.includes("fix"), "with the review issues");
  assert.ok(reviewsCalls.every((c) => c.options.resume === undefined), "the reviewer never sees the builder's session");
  assert.equal(saved.costUsd, 0.4, "2 builds + 2 reviews, nothing counted twice");
});

test("design: files it adds land in impact-map.json and .md, and don't count as the person's edits", async () => {
  const { root, config, state } = setup();
  const { fake } = fakeAgent();
  setQueryForTests(fake);
  try {
    await runPlan(config, state, root);
  } finally {
    setQueryForTests(null);
  }
  const dir = featureDir(root, "demo");
  const map = JSON.parse(readFileSync(join(dir, "impact-map.json"), "utf8"));
  const files = map.services.flatMap((s) => s.changes.map((c) => c.file));
  assert.deepEqual(files, ["src/a.js", "src/shared.js"]);
  assert.match(readFileSync(join(dir, "impact-map.md"), "utf8"), /## Added by design[\s\S]*src\/shared\.js/);
  const design = readFileSync(join(dir, "design.md"), "utf8");
  assert.ok(!design.includes("```json"), "the file list is kept out of design.md");
  const { approvePlan } = await import("../dist/pipeline.js");
  approvePlan(root, loadState(root, "demo"));
  assert.deepEqual(loadState(root, "demo").editedPlanFiles, [], "Keel's own merge isn't mistaken for a person's edit");
});
