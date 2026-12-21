// Planning end to end with a fake model: stage order, session reuse, cost accounting, budgets,
// interruptions and the plan gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runStage } from "../dist/agent.js";
import { answerQuestions, approvePlan, runPlan } from "../dist/plan.js";
import { featureDir, loadState } from "../dist/state.js";
import { answerJson, CACHED, fakeModel, FRESH, MAP, near, planner, setup, withModel } from "./support.js";

test("planning chains sessions: each stage continues the conversation of the stage before it", async () => {
  const { root, run } = setup();
  const fake = planner();
  await withModel(fake, () => runPlan(run));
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
  const { root, run } = setup();
  await withModel(planner(), () => runPlan(run));
  const saved = loadState(root, "demo");
  near(saved.costUsd, FRESH + 4 * CACHED, "1 fresh stage + 4 continued");
  assert.deepEqual({ ...saved.usage, costUsd: 0 }, { costUsd: 0, input: 700, output: 100, cacheRead: 3600, cacheWrite: 500 });
  assert.equal(saved.runs.length, 5);
  assert.deepEqual(saved.runs.map((r) => r.resumed), [false, true, true, true, true]);
  assert.ok(saved.runs.every((r) => r.model === "test:fake"));
});

test("reuseSessions: false gives every stage a fresh session", async () => {
  const { root, run } = setup({ reuseSessions: false });
  const fake = planner();
  await withModel(fake, () => runPlan(run));
  assert.ok(fake.calls.every((c) => c.userTurns === 1));
  near(loadState(root, "demo").costUsd, 5 * FRESH);
});

test("a session that can't be continued falls back to a fresh one", async () => {
  const { root, run } = setup();
  const fake = planner({ failOnHistory: true });
  await withModel(fake, () => runPlan(run));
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
  assert.equal(result.stopped, "turns");
});

test("budgets: a stage stops at the request that spends the money, and the next run carries on in its session", async () => {
  // Each request costs 0.0825 fresh, then 0.0465; the third tool call passes 0.15.
  const { root, config, run } = setup({ budgets: { maxCostUsd: 0.15 } });
  let looking = true;
  const fake = fakeModel(() => (looking ? { tools: [{ name: "Glob", input: { pattern: "*.md" } }] } : answerJson({ questions: [] })));
  await withModel(fake, async () => {
    await runPlan(run);
    assert.equal(process.exitCode, 2, "stopping early isn't success");
  });
  assert.equal(fake.calls.length, 2);
  let saved = loadState(root, "demo");
  assert.equal(saved.phase, "new");
  near(saved.costUsd, 2 * FRESH, "a stage that didn't finish still counts");
  assert.equal(saved.interrupted, "questions");

  // Still over budget: nothing is sent.
  await withModel(fake, () => runPlan({ config, state: saved, root }));
  assert.equal(fake.calls.length, 2);

  looking = false;
  config.budgets.maxCostUsd = 15;
  await withModel(planner({ onCarryOn: () => answerJson({ questions: [] }) }), async () => {
    await runPlan({ config, state: saved, root });
  });
  saved = loadState(root, "demo");
  assert.equal(saved.phase, "designed");
  assert.equal(saved.interrupted, undefined);
  assert.equal(saved.runs[1].resumed, true, "it went on in the session it had");
});

test("budgets: the stage that reaches the limit keeps its answer, so finishing the plan never costs it twice", async () => {
  const { root, run } = setup({ budgets: { maxCostUsd: FRESH + 4 * CACHED - 0.001 } });
  await withModel(planner(), () => runPlan(run));
  assert.equal(loadState(root, "demo").phase, "designed");
  assert.ok(existsSync(join(featureDir(root, "demo"), "design.md")));
});

test("bad JSON: the agent is told what's wrong and asked again in the same session", async () => {
  const { root, run } = setup();
  let maps = 0;
  const good = planner();
  const fake = fakeModel((call) => {
    if (call.prompt.includes("Keel couldn't use the JSON")) {
      assert.match(call.prompt, /services\.0\.changes\.0\.kind/);
      assert.equal(call.tools.length, 3);
      return answerJson(MAP);
    }
    if (call.prompt.includes("Stage: Map")) {
      maps++;
      return `## Impact\nThe prose.\n\n${answerJson({ ...MAP, services: [{ name: "src", changes: [{ file: "a", kind: "rewrite", reason: "r" }] }] })}`;
    }
    return good.respond(call);
  });
  await withModel(fake, () => runPlan(run));
  assert.equal(maps, 1);
  assert.equal(loadState(root, "demo").phase, "designed");
  assert.match(readFileSync(join(featureDir(root, "demo"), "impact-map.md"), "utf8"), /The prose\./, "the first answer's text is kept");
});

test("questions: handed back without a terminal; the answers are saved before anything else is paid for", async () => {
  const { root, config, state, run } = setup();
  state.nonInteractive = false;
  let down = false;
  const good = planner({ questions: [{ question: "Which colour?", why: "It shows" }] });
  const fake = fakeModel((call) => {
    if (down) throw new Error("connection lost");
    return good.respond(call);
  });
  await withModel(fake, async () => {
    await runPlan(run);
    assert.equal(loadState(root, "demo").phase, "questions");
    assert.equal(fake.calls.length, 1);
    down = true;
    await assert.rejects(answerQuestions(run, "1. Teal"), /spec step didn't finish: .*connection lost.*keel resume demo/);
    down = false;
    const saved = loadState(root, "demo");
    assert.equal(saved.phase, "answered");
    await runPlan({ config, state: saved, root });
  });
  assert.equal(loadState(root, "demo").phase, "designed");
  assert.match(fake.calls.at(-1).firstPrompt + fake.calls.at(-1).prompt, /<prd>/);
  assert.match(readFileSync(join(featureDir(root, "demo"), "questions.md"), "utf8"), /Which colour[\s\S]*1\. Teal/);
  await assert.rejects(answerQuestions({ config, state: loadState(root, "demo"), root }, "again"), /isn't waiting for answers/);
});

test("the gate: opens only on a finished plan, and notices which files the person edited", async () => {
  const { root, state, run } = setup();
  assert.throws(() => approvePlan(root, state), /Nothing to approve/);
  await withModel(planner(), () => runPlan(run));
  const file = join(featureDir(root, "demo"), "design.md");
  writeFileSync(file, readFileSync(file, "utf8") + "Use a Map.\n");
  approvePlan(root, loadState(root, "demo"));
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "approved");
  assert.deepEqual(saved.editedPlanFiles, ["design.md"]);
});

test("design: files it adds land in impact-map.json and .md, and don't count as the person's edits", async () => {
  const { root, run } = setup();
  await withModel(planner(), () => runPlan(run));
  const dir = featureDir(root, "demo");
  const map = JSON.parse(readFileSync(join(dir, "impact-map.json"), "utf8"));
  const files = map.services.flatMap((s) => s.changes.map((c) => c.file));
  assert.deepEqual(files, ["src/a.js", "src/shared.js"]);
  assert.match(readFileSync(join(dir, "impact-map.md"), "utf8"), /## Added by design[\s\S]*src\/shared\.js/);
  const design = readFileSync(join(dir, "design.md"), "utf8");
  assert.ok(!design.includes("```json"), "the file list is kept out of design.md");
  approvePlan(root, loadState(root, "demo"));
  assert.deepEqual(loadState(root, "demo").editedPlanFiles, [], "Keel's own merge isn't mistaken for a person's edit");
});
