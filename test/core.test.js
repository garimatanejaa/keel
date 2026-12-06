// Unit tests for the parts of Keel that must never depend on a model: safety, parsing, state, prompts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guard, extractJson, stripJson } from "../dist/agent.js";
import { ImpactMap, predictedFiles } from "../dist/impact.js";
import { newer } from "../dist/update.js";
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
  const shared = ["mcp"];
  const provided = {
    "understand-questions": ["prd"],
    "understand-spec": ["prd", "answers"],
    map: ["spec"],
    size: ["spec", "impact"],
    design: ["spec", "impact", "sizing"],
    build: ["spec", "impact", "design", "conventions", "precedence", "round", "issues", "testCommand"],
    review: ["spec", "impact", "design", "conventions", "precedence", "diff", "checks"],
  };
  const dir = new URL("../prompts/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const name = file.replace(/\.md$/, "");
    assert.ok(provided[name], `unexpected prompt ${file}`);
    const used = [...readFileSync(new URL(file, dir), "utf8").matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
    for (const v of used) assert.ok([...shared, ...provided[name]].includes(v), `${file} uses {{${v}}}`);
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
