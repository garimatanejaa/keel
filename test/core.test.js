// Unit tests for the parts of Keel that must never depend on a model: safety, parsing, state, prompts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guard, extractJson, stripJson } from "../dist/agent.js";
import { ADDED_BY_DESIGN, ImpactMap, mergeDesignFiles, predictedFiles } from "../dist/impact.js";
import { newer } from "../dist/update.js";
import { add, cacheHitRate, delta, fromResult, ZERO } from "../dist/usage.js";
import { context } from "../dist/prompts.js";
import { approvePlan } from "../dist/pipeline.js";
import { createFeature, featureDir, loadState, slugify } from "../dist/state.js";

process.env.NO_COLOR = "1";
const call = (h, tool_name, tool_input) =>
  h({ hook_event_name: "PreToolUse", tool_name, tool_input }, undefined, { signal: new AbortController().signal });
const decision = async (h, tool, input) => (await call(h, tool, input)).hookSpecificOutput?.permissionDecision ?? "allow";

test("guard: builders may edit and run tests inside their worktree only", async () => {
  const g = guard("/repo/wt", "build", ["/repo/wt/docs/prds/pong.md"]);
  const cases = [
    ["Bash", { command: "npm test" }, "allow"],
    ["Bash", { command: "git status && git diff" }, "allow"],
    ["Bash", { command: "git push origin keel/x" }, "deny"],
    ["Bash", { command: "git commit -m hi" }, "deny"],
    ["Bash", { command: "gh pr merge 3" }, "deny"],
    ["Bash", { command: "git reset --hard HEAD~1" }, "deny"],
    ["Edit", { file_path: "/repo/wt/src/a.ts" }, "allow"],
    ["Write", { file_path: "src/new.ts" }, "allow"],
    ["Write", { file_path: "/repo/other/a.ts" }, "deny"],
    ["Edit", { file_path: "/repo/wt/docs/prds/pong.md" }, "deny"],
    ["Edit", { file_path: "docs/prds/pong.md" }, "deny"],
  ];
  for (const [tool, input, want] of cases) assert.equal(await decision(g, tool, input), want, `${tool} ${JSON.stringify(input)}`);
});

test("guard: read-only stages can't edit or run commands", async () => {
  const g = guard("/repo", "read");
  assert.equal(await decision(g, "Read", { file_path: "/repo/a.ts" }), "allow");
  assert.equal(await decision(g, "Edit", { file_path: "/repo/a.ts" }), "deny");
  assert.equal(await decision(g, "Bash", { command: "ls" }), "deny");
});

test("extractJson takes the last json block; stripJson keeps the prose", () => {
  const text = "Plan\n```json\n{\"a\":1}\n```\nmore\n```json\n{\"b\":2}\n```";
  assert.deepEqual(extractJson(text), { b: 2 });
  assert.equal(stripJson("Hello\n\n```json\n{}\n```"), "Hello");
  assert.throws(() => extractJson("no json here"), /valid JSON/);
});

test("impact map: schema defaults and predicted files are normalised and unique", () => {
  const map = ImpactMap.parse({
    summary: "s",
    services: [
      { name: "a", changes: [{ file: "./src/x.ts", kind: "modify", reason: "r" }, { file: "src/x.ts", kind: "modify", reason: "r" }] },
      { name: "b", changes: [{ file: "test/y.ts", kind: "add", reason: "r" }] },
    ],
  });
  assert.deepEqual(map.risks, []);
  assert.deepEqual(predictedFiles(map), ["src/x.ts", "test/y.ts"]);
});

test("every prompt only uses variables Keel provides", () => {
  const provided = {
    "understand-questions": ["context", "mcp"],
    "understand-spec": ["context", "mcp"],
    map: ["context", "mcp"],
    size: ["context", "mcp"],
    design: ["context", "mcp"],
    build: ["context", "mcp", "precedence", "round", "issues", "testCommand"],
    "build-followup": ["precedence", "round", "issues", "checks", "testCommand"],
    review: ["context", "mcp", "precedence", "diff", "checks"],
  };
  const dir = new URL("../prompts/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const name = file.replace(/\.md$/, "");
    assert.ok(provided[name], `unexpected prompt ${file}`);
    const text = readFileSync(new URL(file, dir), "utf8");
    const used = [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
    for (const v of used) assert.ok(provided[name].includes(v), `${file} uses {{${v}}}`);
    // Shared material first, instructions after: the longest stable prefix for the prompt cache.
    if (used.includes("context")) assert.ok(text.startsWith("{{context}}"), `${file} must start with {{context}}`);
  }
});

test("the plan gate notices which plan files the person edited", () => {
  const root = mkdtempSync(join(tmpdir(), "keel-"));
  const state = createFeature(root, "demo", { repoPath: root, baseRef: "main" });
  const dir = featureDir(root, "demo");
  const sha = (t) => createHash("sha256").update(t).digest("hex");
  const files = { "spec.md": "spec\n", "design.md": "design\n", "sizing.md": "size\n" };
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  state.planHashes = Object.fromEntries(Object.entries(files).map(([f, t]) => [f, sha(t)]));
  state.phase = "designed";
  writeFileSync(join(dir, "design.md"), "design, edited by a person\n");
  approvePlan(root, state);
  const saved = loadState(root, "demo");
  assert.equal(saved.phase, "approved");
  assert.deepEqual(saved.editedPlanFiles, ["design.md"]);
});

test("approve refuses before the plan exists", () => {
  const root = mkdtempSync(join(tmpdir(), "keel-"));
  const state = createFeature(root, "early", { repoPath: root, baseRef: "main" });
  assert.throws(() => approvePlan(root, state), /Nothing to approve/);
});

test("update check compares versions numerically", () => {
  assert.equal(newer("0.10.0", "0.9.3"), true);
  assert.equal(newer("0.2.0", "0.2.0"), false);
  assert.equal(newer("0.1.9", "0.2.0"), false);
  assert.equal(newer("1.0.0", "0.99.99"), true);
});

test("slugify makes safe feature names", () => {
  assert.equal(slugify("Saved Carts.md"), "saved-carts");
  assert.equal(slugify("***"), "feature");
});

test("plugin: manifest version matches package.json and every skill is user-invoked", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const plugin = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
  assert.equal(plugin.version, pkg.version);
  const skills = new URL("../skills/", import.meta.url);
  for (const name of readdirSync(skills)) {
    const md = readFileSync(new URL(`${name}/SKILL.md`, skills), "utf8");
    assert.match(md, new RegExp(`^---\\nname: ${name}\\n`), `${name}/SKILL.md frontmatter`);
    assert.match(md, /disable-model-invocation: true/, `${name} must only run when the user asks`);
  }
});

test("usage: totals come from modelUsage, and a resumed session is only charged what it added", () => {
  const t = fromResult({
    total_cost_usd: 0.5,
    modelUsage: {
      a: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 900, cacheCreationInputTokens: 50, costUSD: 0.4 },
      b: { inputTokens: 20, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 },
    },
  });
  assert.deepEqual(t, { costUsd: 0.5, input: 120, output: 15, cacheRead: 900, cacheWrite: 50 });
  const base = { costUsd: 0.3, input: 100, output: 10, cacheRead: 400, cacheWrite: 50 };
  assert.deepEqual(delta(t, base), { costUsd: 0.2, input: 20, output: 5, cacheRead: 500, cacheWrite: 0 });
  // Totals lower than the baseline: the SDK had no saved totals, so everything is new spend.
  assert.deepEqual(delta(base, t), base);
  assert.equal(cacheHitRate({ ...ZERO, input: 100, cacheRead: 300 }), 0.75);
  assert.deepEqual(add(ZERO, base), base);
});

test("context: shared material always comes in the same order", () => {
  const out = context({ design: "D", prd: "P", spec: "S" });
  assert.equal(out, "<prd>\nP\n</prd>\n\n<spec>\nS\n</spec>\n\n<design>\nD\n</design>");
});

test("design files: extras join the impact map, nothing is removed, duplicates are ignored", () => {
  const map = ImpactMap.parse({
    summary: "s",
    services: [{ name: "games", changes: [{ file: "src/games/pong.js", kind: "add", reason: "r" }, { file: "src/keys.js", kind: "modify", reason: "r" }] }],
  });
  const { map: merged, added, notInDesign } = mergeDesignFiles(map, [
    { file: "./src/games/pong.js", kind: "add", reason: "" },
    { file: "src/games/shared.js", kind: "modify", reason: "generalise createPaddle" },
    { file: "src/games/shared.js", kind: "modify", reason: "dup" },
  ]);
  assert.deepEqual(added, ["src/games/shared.js"]);
  assert.deepEqual(notInDesign, ["src/keys.js"], "reported, but still in the map");
  assert.deepEqual(predictedFiles(merged), ["src/games/pong.js", "src/keys.js", "src/games/shared.js"]);
  const extra = merged.services.find((s) => s.name === ADDED_BY_DESIGN).changes;
  assert.deepEqual(extra, [{ file: "src/games/shared.js", kind: "modify", reason: "generalise createPaddle", evidence: "design.md" }]);
  // Nothing new: the map comes back unchanged.
  assert.equal(mergeDesignFiles(map, [{ file: "src/keys.js", kind: "modify", reason: "" }]).map, map);
});
