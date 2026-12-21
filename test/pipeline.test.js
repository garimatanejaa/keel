// The planning and build pipelines end to end with a fake model: stage order, session reuse, cost
// accounting, and real tool calls going through Keel's own tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStage } from "../dist/agent.js";
import { setModelForTests } from "../dist/models.js";
import { runPlan } from "../dist/pipeline.js";
import { createFeature, featureDir, loadState } from "../dist/state.js";

process.env.NO_COLOR = "1";

const MAP = {
  summary: "s",
  services: [{ name: "src", changes: [{ file: "src/a.js", kind: "modify", reason: "r" }] }],
};

// USD per million tokens, picked so the sums are easy to check by hand.
const PRICE = { input: 100, output: 1000, cacheRead: 10, cacheWrite: 125 };
// A fresh request reads 500 new tokens; one that continues a session reads 50 and gets 900 from the cache.
const FRESH = (500 * 100 + 20 * 1000 + 100 * 125) / 1e6; // 0.0825
const CACHED = (50 * 100 + 20 * 1000 + 900 * 10 + 100 * 125) / 1e6; // 0.0465
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ""} ${a} ≈ ${b}`);

const textOf = (message) =>
  typeof message.content === "string" ? message.content : message.content.filter((p) => p.type === "text").map((p) => p.text).join("");

/**
 * A fake language model in the AI SDK's own provider format. `respond` sees one request and returns
 * the answer text, or { tools: [{ name, input }] } to call tools. Every request is recorded.
 */
function fakeModel(respond) {
  const calls = [];
  let ids = 0;
  const make = (id) => ({
    specificationVersion: "v4",
    provider: "test",
    modelId: id.split(":")[1],
    supportedUrls: {},
    async doGenerate(options) {
      const messages = options.prompt;
      const users = messages.filter((m) => m.role === "user");
      const call = {
        model: id,
        system: messages.filter((m) => m.role === "system").map(textOf).join("\n"),
        prompt: textOf(users[users.length - 1]),
        firstPrompt: textOf(users[0]),
        userTurns: users.length,
        afterTool: messages[messages.length - 1].role === "tool",
        toolResults: messages.filter((m) => m.role === "tool").flatMap((m) => m.content),
        tools: (options.tools ?? []).map((t) => t.name),
      };
      calls.push(call);
      const answer = respond(call);
      const resumed = call.userTurns > 1;
      const content =
        typeof answer === "string"
          ? [{ type: "text", text: answer }]
          : answer.tools.map((t) => ({ type: "tool-call", toolCallId: `call_${++ids}`, toolName: t.name, input: JSON.stringify(t.input) }));
      return {
        content,
        finishReason: { unified: typeof answer === "string" ? "stop" : "tool-calls", raw: undefined },
        usage: {
          inputTokens: { total: resumed ? 1050 : 600, noCache: resumed ? 50 : 500, cacheRead: resumed ? 900 : 0, cacheWrite: 100 },
          outputTokens: { total: 20, text: 20, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  return { make, calls };
}

/** Answers each planning stage with what Keel expects from it. */
function planner({ failOnHistory = false } = {}) {
  return fakeModel((call) => {
    if (failOnHistory && call.userTurns > 1) throw new Error("the provider refused the conversation");
    const p = call.prompt;
    if (p.includes("Stage: Understand (questions)")) return '```json\n{ "questions": [] }\n```';
    if (p.includes("Stage: Map")) return "## Impact\nsrc/a.js\n\n```json\n" + JSON.stringify(MAP) + "\n```";
    if (p.includes("Stage: Design"))
      return (
        "# Design\nok\n\n```json\n" +
        JSON.stringify({ files: [{ file: "src/a.js", kind: "modify", reason: "r" }, { file: "src/shared.js", kind: "modify", reason: "generalise a helper" }] }) +
        "\n```"
      );
    return "# Output\nok";
  });
}

function setup(reuseSessions = true) {
  const root = mkdtempSync(join(tmpdir(), "keel-pipe-"));
  const config = {
    root, conventions: "conventions.md", mcpServers: {}, cache: { reuseSessions },
    model: "test:fake", pricing: { "test:fake": PRICE, "test:other": PRICE },
    repo: { path: root, baseBranch: "main" },
    build: { sandbox: "auto", network: true, passEnv: [] },
    budgets: { maxTurnsPerStage: 40, maxBuildTurns: 120, maxReviewRounds: 3, maxCostUsd: 15 },
  };
  const state = createFeature(root, "demo", { repoPath: root, baseRef: "main", nonInteractive: true });
  writeFileSync(join(featureDir(root, "demo"), "prd.md"), "# Demo\nDo a thing.\n");
  return { root, config, state };
}

async function withModel(fake, fn) {
  setModelForTests(fake.make);
  try {
    return await fn();
  } finally {
    setModelForTests(null);
  }
}

test("planning chains sessions: each stage continues the conversation of the stage before it", async () => {
  const { root, config, state } = setup();
  const fake = planner();
  await withModel(fake, () => runPlan(config, state, root));
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "designed");
  const { calls } = fake;
  assert.equal(calls.length, 5, "questions, spec, map, size, design");
  assert.equal(calls[0].userTurns, 1, "the first stage starts fresh");
  calls.slice(1).forEach((call, i) => {
    assert.equal(call.userTurns, i + 2, `stage ${i + 2} carries every earlier stage's conversation`);
    assert.equal(call.firstPrompt, calls[0].prompt);
  });
  // Each stage is a fork: its own session id, so the one it came from is kept for a rerun.
  const ids = ["questions", "spec", "map", "size", "design"].map((k) => saved.sessions[k]);
  assert.equal(new Set(ids).size, 5);
  // The system prompt never changes, so the cache can reuse it.
  assert.equal(new Set(calls.map((c) => c.system)).size, 1);
  // Shared material comes first in every prompt.
  for (const c of calls) assert.ok(c.prompt.startsWith("<prd>"), "prompt starts with the PRD");
  // Planning is read-only: no tool that edits or runs commands is even offered.
  for (const c of calls) assert.deepEqual(c.tools.sort(), ["Glob", "Grep", "Read"]);
});

test("cost: every request is priced from its tokens, and continued sessions are charged only what they added", async () => {
  const { root, config, state } = setup();
  await withModel(planner(), () => runPlan(config, state, root));
  const saved = loadState(root, "demo");
  near(saved.costUsd, FRESH + 4 * CACHED, "1 fresh stage + 4 continued");
  assert.deepEqual({ ...saved.usage, costUsd: 0 }, { costUsd: 0, input: 700, output: 100, cacheRead: 3600, cacheWrite: 500 });
  assert.equal(saved.runs.length, 5);
  assert.deepEqual(saved.runs.map((r) => r.resumed), [false, true, true, true, true]);
  assert.ok(saved.runs.every((r) => r.model === "test:fake"));
});

test("reuseSessions: false gives every stage a fresh session", async () => {
  const { root, config, state } = setup(false);
  const fake = planner();
  await withModel(fake, () => runPlan(config, state, root));
  assert.ok(fake.calls.every((c) => c.userTurns === 1));
  near(loadState(root, "demo").costUsd, 5 * FRESH);
});

test("a session that can't be continued falls back to a fresh one", async () => {
  const { root, config, state } = setup();
  const fake = planner({ failOnHistory: true });
  await withModel(fake, () => runPlan(config, state, root));
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "designed");
  // 1 fresh + 4 × (refused, fresh retry)
  assert.equal(fake.calls.length, 9);
  near(saved.costUsd, 5 * FRESH);
  assert.ok(readFileSync(join(featureDir(root, "demo"), "design.md"), "utf8").includes("ok"));
});

test("a session from another model isn't continued: the stage starts fresh on the new one", async () => {
  const { root, config } = setup();
  const fake = fakeModel(() => "hi");
  const base = { stage: "map", system: "s", cwd: root, access: "read", noMcp: true };
  await withModel(fake, async () => {
    const first = await runStage({ ...base, config, prompt: "one" });
    assert.ok(first.ok && first.sessionId);
    const second = await runStage({ ...base, config: { ...config, model: "test:other" }, prompt: "two", resume: first.sessionId, fork: true });
    assert.equal(second.resumed, false);
    assert.equal(second.model, "test:other");
  });
  assert.equal(fake.calls[1].userTurns, 1);
  assert.equal(fake.calls[1].model, "test:other");
});

test("budgets: a stage stops after maxTurns model requests", async () => {
  const { root, config } = setup();
  const fake = fakeModel(() => ({ tools: [{ name: "Glob", input: { pattern: "*.md" } }] }));
  const result = await withModel(fake, () =>
    runStage({ stage: "map", config, system: "s", prompt: "loop forever", cwd: root, access: "read", noMcp: true, maxTurns: 3 }),
  );
  assert.equal(fake.calls.length, 3);
  assert.equal(result.ok, false);
  assert.equal(result.error, "error_max_turns");
});

test("build: real tool calls edit the worktree; round 2 continues the builder's session; the reviewer is always fresh", async () => {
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

  let builds = 0;
  let reviews = 0;
  const fake = fakeModel((call) => {
    if (call.prompt.includes("Stage: Review")) {
      reviews++;
      const verdict = reviews === 1 ? "changes" : "pass";
      return "```json\n" + JSON.stringify({ verdict, summary: verdict, issues: reviews === 1 ? [{ file: "a.js", severity: "major", comment: "fix" }] : [] }) + "\n```";
    }
    if (call.afterTool) return "done";
    builds++;
    // The builder writes through Keel's Write tool, and tries a push that the guard blocks.
    return {
      tools: [
        { name: "Write", input: { file_path: "a.js", content: `export const a = ${100 + builds};\n` } },
        { name: "Bash", input: { command: "git push origin HEAD" } },
      ],
    };
  });
  await withModel(fake, () => runBuild(config, state, root));
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "built");
  const buildCalls = fake.calls.filter((c) => c.prompt.includes("Stage: Build"));
  const reviewCalls = fake.calls.filter((c) => c.prompt.includes("Stage: Review"));
  assert.equal(buildCalls.length, 4, "2 rounds × (tool calls, then the answer)");
  assert.deepEqual(buildCalls[0].tools.sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
  assert.equal(buildCalls[0].userTurns, 1);
  assert.equal(buildCalls[2].userTurns, 2, "round 2 continues round 1's conversation");
  assert.ok(buildCalls[2].prompt.startsWith("## Stage: Build, round 2"), "round 2 gets the short follow-up prompt");
  assert.ok(buildCalls[2].prompt.includes("fix"), "with the review issues");
  assert.ok(reviewCalls.every((c) => c.userTurns === 1), "the reviewer never sees the builder's session");
  assert.match(JSON.stringify(buildCalls[1].toolResults), /Blocked by Keel/, "the push was blocked");
  const head = execFileSync("git", ["show", `${saved.branch ?? "keel/demo"}:a.js`], { cwd: root, encoding: "utf8" });
  assert.equal(head, "export const a = 102;\n", "the builder's second edit is what Keel committed");
  near(saved.costUsd, 2 * FRESH + 2 * CACHED + 2 * FRESH, "round 1 (2 fresh), round 2 (2 cached), 2 fresh reviews");
});

test("design: files it adds land in impact-map.json and .md, and don't count as the person's edits", async () => {
  const { root, config, state } = setup();
  await withModel(planner(), () => runPlan(config, state, root));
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
