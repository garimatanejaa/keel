// Shared by the tests that run the pipeline: a fake language model, and a throwaway project to plan and build.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setModelForTests } from "../dist/models.js";
import { createFeature, featureDir } from "../dist/state.js";

process.env.NO_COLOR = "1";

export const MAP = {
  summary: "s",
  services: [{ name: "src", changes: [{ file: "src/a.js", kind: "modify", reason: "r" }] }],
};

// USD per million tokens, picked so the sums are easy to check by hand.
export const PRICE = { input: 100, output: 1000, cacheRead: 10, cacheWrite: 125 };
// A fresh request reads 500 new tokens; one that continues a session reads 50 and gets 900 from the cache.
export const FRESH = (500 * 100 + 20 * 1000 + 100 * 125) / 1e6; // 0.0825
export const CACHED = (50 * 100 + 20 * 1000 + 900 * 10 + 100 * 125) / 1e6; // 0.0465
export const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ""} ${a} ≈ ${b}`);

const textOf = (message) =>
  typeof message.content === "string" ? message.content : message.content.filter((p) => p.type === "text").map((p) => p.text).join("");

/**
 * A fake language model in the AI SDK's own provider format. `respond` sees one request and returns
 * the answer text, or { tools: [{ name, input }] } to call tools. Every request is recorded.
 */
export function fakeModel(respond) {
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
        pictures: users.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "file").map((p) => p.data?.data ?? p.data),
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
  return { make, calls, respond };
}

/** Answers each planning stage with what Keel expects from it. */
export function planner({ failOnHistory = false, questions = [], onCarryOn } = {}) {
  return fakeModel((call) => {
    if (failOnHistory && call.userTurns > 1) throw new Error("the provider refused the conversation");
    const p = call.prompt;
    if (p.startsWith("You were stopped before you finished")) return onCarryOn(call);
    if (p.includes("Stage: Understand (questions)")) return answerJson({ questions });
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

export function setup({ reuseSessions = true, budgets = {}, repo = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "keel-pipe-"));
  const config = {
    root, conventions: "conventions.md", mcpServers: {}, cache: { reuseSessions },
    model: "test:fake", pricing: { "test:fake": PRICE, "test:other": PRICE },
    repo: { path: root, baseBranch: "main", ...repo },
    build: { sandbox: "auto", network: true, passEnv: [], passFiles: [] },
    budgets: { maxTurnsPerStage: 40, maxBuildTurns: 120, maxReviewRounds: 3, maxCostUsd: 15, ...budgets },
  };
  const state = createFeature(root, "demo", { repoPath: root, baseRef: "main", nonInteractive: true });
  writeFileSync(join(featureDir(root, "demo"), "prd.md"), "# Demo\nDo a thing.\n");
  return { root, config, state, run: { config, state, root } };
}

export async function withModel(fake, fn) {
  setModelForTests(fake.make);
  try {
    return await fn();
  } finally {
    setModelForTests(null);
    process.exitCode = undefined; // Keel sets it when it stops early; that isn't this test failing
  }
}

export const answerJson = (value) => "```json\n" + JSON.stringify(value) + "\n```";
export const review = (verdict, issues = [], summary = verdict) => answerJson({ verdict, summary, issues });
export const issue = (severity, comment) => ({ file: "a.js", line: 1, severity, comment });

/** A project whose plan is approved, ready to build: a git repo with one commit on main. */
export function approved(options) {
  const project = setup(options);
  const { root, state } = project;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, ".gitignore"), ".keel/\n");
  writeFileSync(join(root, "a.js"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  for (const f of ["spec.md", "impact-map.md", "design.md"]) writeFileSync(join(featureDir(root, "demo"), f), `# ${f}\n`);
  state.phase = "approved";
  return { ...project, git, worktree: join(root, ".keel", "worktrees", "demo") };
}

/**
 * A model for builds: `build(n, call)` answers the nth builder request that isn't a reply to a tool
 * result (default: write a new version of a.js), `reviews` are the reviewer's answers in turn.
 */
export function builder({ build = (n) => writeA(`export const a = ${100 + n};\n`), reviews }) {
  let builds = 0;
  const left = [...reviews];
  return fakeModel((call) => {
    if (call.prompt.includes("Stage: Review") || call.prompt.includes("Keel couldn't use the JSON")) return left.length > 1 ? left.shift() : left[0];
    return call.afterTool ? "done" : build(++builds, call);
  });
}
export const writeA = (content) => ({ tools: [{ name: "Write", input: { file_path: "a.js", content } }] });
