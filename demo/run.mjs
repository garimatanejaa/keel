// `npm run demo`: watch Keel take a PRD to a pull request, without an API key.
// The model's answers are scripted (demo/due-dates.mjs); everything else is the real thing.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ANSWERS, dueDates } from "./due-dates.mjs";
import { CLI, makeProject } from "./project.mjs";
import { startScriptedModel } from "./scripted-model.mjs";

if (!existsSync(CLI)) throw new Error("Build Keel first: npm run build");
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const say = (s) => console.log(paint(2, `\n# ${s}`));
const pause = (ms) => new Promise((r) => setTimeout(r, color ? ms : 0));

const model = await startScriptedModel(dueDates, { delayMs: color ? 350 : 0 });
const project = makeProject();
const env = project.env(model.url);

/** Run a command the way a person would, and stop the demo if it fails. */
async function run(shown, file, args, cwd = project.dir) {
  console.log(`\n${paint(36, "$")} ${paint(1, shown)}`);
  await pause(600);
  const code = await new Promise((r) => spawn(file, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] }).on("close", r));
  if (code !== 0) throw new Error(`"${shown}" exited with ${code}`);
}
const keel = (...args) => run(`keel ${args.map((a) => (/[ ;`]/.test(a) ? `"${a}"` : a)).join(" ")}`, process.execPath, [CLI, ...args]);

try {
  say("A small CLI with tests, and a PRD for due dates. The model is scripted, so this costs nothing.");
  await keel("init");
  project.useScriptedModel();
  await keel("plan", "docs/due-dates.md");
  say("Keel wants to know two things before it plans.");
  await keel("answer", "--text", ANSWERS);
  say("The plan is markdown in .keel/due-dates/. Nothing has been edited yet: this is the gate.");
  await keel("approve", "plan");
  await keel("build");
  say("`origin` is a folder in this demo, and `gh` a stand-in that keeps the PR's text.");
  await keel("pr");
  await keel("cost");
  say("What it built, running:");
  const worktree = join(project.dir, ".keel", "worktrees", "due-dates");
  env.TODO_FILE = join(project.base, "todos.json");
  await run("todo add file taxes --due 2026-01-31", process.execPath, ["src/cli.js", "add", "file", "taxes", "--due", "2026-01-31"], worktree);
  await run("todo overdue", process.execPath, ["src/cli.js", "overdue"], worktree);
  say(`Look around in ${project.dir}`);
  console.log(paint(2, `  the plan      .keel/due-dates/\n  the branch    git -C ${relative(project.dir, worktree)} show\n  the PR text   ${project.prFile} (${readFileSync(project.prFile, "utf8").split("\n").length} lines)\n`));
} finally {
  await model.close();
}
