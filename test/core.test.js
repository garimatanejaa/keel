// Unit tests for the parts of Keel that must never depend on a model: safety, parsing, state, prompts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkToolUse, extractJson, stripJson } from "../dist/agent.js";
import { mcpToolName } from "../dist/mcp.js";
import { BUILTIN_PRICES, DEFAULT_MODEL, parseModel, priceFor, resolveModel } from "../dist/models.js";
import { globToRegExp, localTools, runCommand } from "../dist/tools.js";
import { launchFor, sandboxAvailable, scrubbedEnv, seatbeltProfile } from "../dist/sandbox.js";
import { ADDED_BY_DESIGN, ImpactMap, mergeDesignFiles, predictedFiles } from "../dist/impact.js";
import { newer } from "../dist/update.js";
import { add, cacheHitRate, fromTokens, ZERO } from "../dist/usage.js";
import { context } from "../dist/prompts.js";
import { approvePlan } from "../dist/pipeline.js";
import { createFeature, featureDir, loadState, slugify } from "../dist/state.js";

process.env.NO_COLOR = "1";
const allowed = (check, tool, input) => (check(tool, input) === null ? "allow" : "deny");

test("guard: builders may edit and run tests inside their worktree only", () => {
  const check = checkToolUse("/repo/wt", "build", ["/repo/wt/docs/prds/pong.md"]);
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
    ["Write", { file_path: "../other/a.ts" }, "deny"],
    ["Edit", { file_path: "/repo/wt/docs/prds/pong.md" }, "deny"],
    ["Edit", { file_path: "docs/prds/pong.md" }, "deny"],
    ["Read", { file_path: "docs/prds/pong.md" }, "allow"],
    ["Read", { file_path: "/etc/passwd" }, "deny"],
    ["Grep", { pattern: "x", path: "/" }, "deny"],
  ];
  for (const [tool, input, want] of cases) assert.equal(allowed(check, tool, input), want, `${tool} ${JSON.stringify(input)}`);
});

test("guard: read-only stages can't edit or run commands", () => {
  const check = checkToolUse("/repo", "read");
  assert.equal(allowed(check, "Read", { file_path: "/repo/a.ts" }), "allow");
  assert.equal(allowed(check, "Edit", { file_path: "/repo/a.ts" }), "deny");
  assert.equal(allowed(check, "Bash", { command: "ls" }), "deny");
});

/** A small git checkout to run Keel's tools in. */
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "keel-tools-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.js"), "export const a = 1;\nexport const b = 2;\n");
  writeFileSync(join(dir, "src", "b.ts"), "// TODO: b\n");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  writeFileSync(join(dir, "prd.md"), "# PRD\n");
  return dir;
}
const run = (tools, name, input) => tools[name].execute(input, { toolCallId: "t", messages: [] });

test("tools: read-only stages get Read, Grep and Glob, and they work inside the checkout", async () => {
  const dir = checkout();
  const tools = localTools(dir, "read");
  assert.deepEqual(Object.keys(tools).sort(), ["Glob", "Grep", "Read"]);
  assert.match(await run(tools, "Read", { file_path: "src/a.js" }), /1\s+export const a = 1;\n\s*2\s+export const b = 2;/);
  assert.match(await run(tools, "Read", { file_path: "src/a.js", offset: 2, limit: 1 }), /^\s*2\s+export const b/);
  assert.deepEqual((await run(tools, "Glob", { pattern: "**/*.ts" })).trim().split("\n"), ["src/b.ts"]);
  assert.equal((await run(tools, "Grep", { pattern: "TODO" })).trim(), "src/b.ts");
  assert.match(await run(tools, "Grep", { pattern: "const b", output_mode: "content" }), /src\/a\.js:2:export const b = 2;/);
  assert.equal((await run(tools, "Grep", { pattern: "export", glob: "*.js", output_mode: "count" })).trim(), "src/a.js:2");
  assert.match(await run(tools, "Read", { file_path: "/etc/hostname" }), /Blocked by Keel/);
});

test("tools: builders edit, write and run commands; the guard still holds", async () => {
  const dir = checkout();
  const tools = localTools(dir, "build", [join(dir, "prd.md")]);
  assert.deepEqual(Object.keys(tools).sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
  await run(tools, "Edit", { file_path: "src/a.js", old_string: "a = 1", new_string: "a = 42" });
  assert.match(readFileSync(join(dir, "src", "a.js"), "utf8"), /a = 42/);
  assert.match(await run(tools, "Edit", { file_path: "src/a.js", old_string: "export", new_string: "x" }), /2 times/);
  assert.match(await run(tools, "Edit", { file_path: "src/a.js", old_string: "nope", new_string: "x" }), /not found/i);
  await run(tools, "Write", { file_path: "lib/new/c.js", content: "c\n" });
  assert.equal(readFileSync(join(dir, "lib", "new", "c.js"), "utf8"), "c\n");
  const out = await run(tools, "Bash", { command: "echo hi && exit 3" });
  assert.match(out, /Exit code 3/);
  assert.match(out, /hi/);
  assert.match(await run(tools, "Bash", { command: "sleep 5", timeout_ms: 200 }), /Timed out/);
  assert.match(await run(tools, "Write", { file_path: "prd.md", content: "x" }), /Blocked by Keel: The PRD/);
  assert.match(await run(tools, "Bash", { command: "git push" }), /Blocked by Keel/);
  // A symlink that points out of the worktree is outside it.
  const outside = mkdtempSync(join(tmpdir(), "keel-out-"));
  symlinkSync(outside, join(dir, "escape"));
  assert.match(await run(tools, "Write", { file_path: "escape/x.js", content: "x" }), /Blocked by Keel/);
  assert.deepEqual(readdirSync(outside), []);
});

test("glob patterns: ** crosses folders, * doesn't, braces pick one of", () => {
  assert.ok(globToRegExp("**/*.ts").test("a/b/c.ts"));
  assert.ok(globToRegExp("**/*.ts").test("c.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/b.ts"));
  assert.ok(globToRegExp("*.{js,ts}").test("x.ts"));
  assert.ok(!globToRegExp("*.{js,ts}").test("x.tsx"));
});

test("models: provider:model, aliases and bare ids; clear errors otherwise", () => {
  assert.equal(parseModel("openai:gpt-6.2-sol").id, "openai:gpt-6.2-sol");
  assert.equal(parseModel("google/gemini-3.5-flash").id, "google:gemini-3.5-flash");
  assert.equal(parseModel("claude-opus-5-5").id, "anthropic:claude-opus-5-5");
  assert.equal(parseModel("gpt-6.1-terra").id, "openai:gpt-6.1-terra");
  assert.equal(parseModel("sonnet").id, DEFAULT_MODEL);
  assert.throws(() => parseModel("llama"), /<provider>:<model>/);
  assert.throws(() => resolveModel("mistral:large"), /doesn't support the provider "mistral"/);
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.throws(() => resolveModel("openai:gpt-6.2-sol"), /No API key for openai\. Set OPENAI_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  }
  assert.ok(BUILTIN_PRICES[DEFAULT_MODEL], "the default model has a price");
  assert.deepEqual(priceFor("openai:x", { "openai:x": { input: 1, output: 2, cacheRead: 0.1 } }), { input: 1, output: 2, cacheRead: 0.1 });
  assert.equal(priceFor("openai:unknown"), undefined);
});

test("mcp: tool names are mcp__<server>__<tool>, safe for every provider", () => {
  assert.equal(mcpToolName("github", "get_file"), "mcp__github__get_file");
  assert.equal(mcpToolName("my server", "a.b"), "mcp__my_server__a_b");
  assert.ok(mcpToolName("x".repeat(40), "y".repeat(40)).length <= 64);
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

test("usage: cost comes from token counts and the model's price, cache reads and writes priced apart", () => {
  const price = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  const u = fromTokens({ inputTokens: 1500, inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 400 }, outputTokens: 50 }, price);
  assert.deepEqual({ ...u, costUsd: Math.round(u.costUsd * 1e7) / 1e7 }, { costUsd: 0.0018, input: 100, output: 50, cacheRead: 1000, cacheWrite: 400 });
  // No breakdown from the provider: everything that isn't a cache read or write is new input.
  assert.equal(fromTokens({ inputTokens: 300, inputTokenDetails: { cacheReadTokens: 100 }, outputTokens: 0 }, price).input, 200);
  // A cache write without its own price costs what new input costs (OpenAI and Gemini).
  assert.equal(fromTokens({ inputTokens: 1e6, inputTokenDetails: { noCacheTokens: 0, cacheWriteTokens: 1e6 }, outputTokens: 0 }, { input: 3, output: 1, cacheRead: 0 }).costUsd, 3);
  // No price: tokens are still counted, cost is 0.
  assert.equal(fromTokens({ inputTokens: 10, outputTokens: 10 }).costUsd, 0);
  assert.equal(cacheHitRate({ ...ZERO, input: 100, cacheRead: 300 }), 0.75);
  assert.deepEqual(add(ZERO, u), u);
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

test("guard: the usual ways around a string check are caught too", () => {
  const check = checkToolUse("/repo/wt", "build");
  const denied = [
    "git -C . push origin x",
    "g=git; $g push",
    "$(which git) push",
    "gi''t push",
    'g\\it push',
    "git -c user.name=x commit -m a",
    "git --no-pager -c x=y push",
    "env FOO=1 git push",
    "timeout 60 git push",
    "bash -c 'git push'",
    'python3 -c "import os; os.system(\'git push\')"',
    "gh api repos/x/y/pulls -X POST",
    "gh pr create",
    "cd .. && rm -rf wt",
    "cd",
    "cd /tmp && ls",
    "rm -rf ../other",
    "rm -rf ~",
    "rm -rf $HOME/x",
    "echo x > ../outside.txt",
    "echo x >> /etc/hosts",
    "cp -r ~/.ssh .",
    "git branch -D main",
    "git checkout -- .",
    "git config credential.helper store",
    "eval 'git push'",
    "sudo ls",
  ];
  for (const cmd of denied) assert.equal(allowed(check, "Bash", { command: cmd }), "deny", cmd);

  const fine = [
    "npm test",
    "npm run lint -- --fix",
    "FOO=1 npm test",
    "timeout 60 npm test",
    "git status && git diff --stat HEAD",
    "git log --oneline -5",
    "git -C src status",
    "git diff -- src/push.ts",
    "cd src && ls",
    "rm -rf dist node_modules/.cache",
    "echo hi > out.txt 2>&1",
    "npx tsc --noEmit 2>/dev/null",
    "ls | grep test",
    "node -e 'const f = () => 1; console.log(f())'",
    "mkdir -p src/new && touch src/new/a.ts",
  ];
  for (const cmd of fine) assert.equal(allowed(check, "Bash", { command: cmd }), "allow", cmd);
});

test("sandbox: builder commands never see API keys or tokens, and can't be asked for a password", () => {
  const env = scrubbedEnv({
    PATH: "/bin", HOME: "/home/x", NODE_ENV: "test",
    ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", GOOGLE_GENERATIVE_AI_API_KEY: "c", GEMINI_API_KEY: "d",
    GH_TOKEN: "e", GITHUB_TOKEN: "f", NPM_TOKEN: "g", AWS_SECRET_ACCESS_KEY: "h", SSH_AUTH_SOCK: "/tmp/s",
    MY_REGISTRY_TOKEN: "i",
  }, ["MY_REGISTRY_TOKEN"]);
  assert.deepEqual(
    Object.keys(env).filter((k) => !/^(GIT_|GCM_|GH_PROMPT|SSH_ASKPASS)/.test(k)).sort(),
    ["HOME", "MY_REGISTRY_TOKEN", "NODE_ENV", "PATH"],
  );
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});

test("sandbox: macOS profile denies writes except the allowed folders; Linux uses bubblewrap when installed", () => {
  const profile = seatbeltProfile(["/w/wt", "/tmp"], false);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.match(profile, /\(subpath "\/w\/wt"\)/);
  assert.match(profile, /\(deny network\*\)/);
  assert.doesNotMatch(seatbeltProfile(["/w"], true), /deny network/);
  assert.equal(launchFor("/w", "ls", { sandbox: "off", network: true, passEnv: [] }).sandbox, null);
  const linux = launchFor("/w", "ls", { sandbox: "auto", network: false, passEnv: [] }, "linux");
  if (linux.sandbox === "bubblewrap") assert.ok(linux.args.includes("--unshare-net"));
  else assert.deepEqual([linux.file, ...linux.args], ["bash", "-c", "ls"]);
  assert.throws(() => launchFor("/w", "ls", { sandbox: "required", network: true, passEnv: [] }, "win32"), /required/);
});

test("sandbox: when the OS has one, a build command can't write outside its worktree", { skip: !sandboxAvailable() && "no OS sandbox on this machine" }, async () => {
  const dir = checkout();
  const outsideDir = mkdtempSync(join(homedir(), ".keel-sandbox-test-"));
  try {
    const out = await runCommand(dir, `echo ok > inside.txt && echo bad > ${JSON.stringify(join(outsideDir, "x.txt"))}`, 20_000);
    assert.equal(readFileSync(join(dir, "inside.txt"), "utf8").trim(), "ok");
    assert.ok(!existsSync(join(outsideDir, "x.txt")), out);
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
