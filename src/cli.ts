#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { Command } from "commander";
import { loadConfig } from "./config.js";
import { init } from "./init.js";
import { c, log, setLogFile } from "./log.js";
import { answerQuestions, approvePlan, openPr, runBuild, runPlan } from "./pipeline.js";
import { runReplay } from "./replay.js";
import { createFeature, featureDir, KEEL_DIR, latestFeature, loadState, slugify, type FeatureState } from "./state.js";
import { latestVersion, newer, notifyIfOutdated, PACKAGE } from "./update.js";

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const root = process.cwd();
const program = new Command();

/** Load a feature and send its output to .keel/<feature>/run.log as well. */
function feature(name?: string): FeatureState {
  const state = loadState(root, name ?? latestFeature(root));
  setLogFile(join(featureDir(root, state.slug), "run.log"));
  return state;
}

program.name("keel").description("PRD in, reviewed pull request out.").version(VERSION);

program
  .command("init")
  .description("write keel.config.json and conventions.md in this folder")
  .action(() => init(root));

program
  .command("plan")
  .argument("<prd>", "path to the PRD (markdown)")
  .option("-n, --name <slug>", "feature name (defaults to the PRD's file name)")
  .option("-y, --yes", "don't ask questions; Keel records its assumptions instead")
  .option("--no-mcp", "use only built-in tools on the local checkout")
  .description("run Understand → Map → Size → Design, then stop at the plan gate")
  .action(async (prd: string, opts: { name?: string; yes?: boolean; mcp: boolean }) => {
    const config = loadConfig(root);
    if (!existsSync(prd)) throw new Error(`No such file: ${prd}`);
    const slug = opts.name ?? slugify(basename(prd));
    const firstLine = readFileSync(prd, "utf8").split("\n").find((l) => l.trim()) ?? slug;
    const inRepo = relative(config.repo.path, resolve(prd));
    const state = createFeature(root, slug, {
      repoPath: config.repo.path,
      baseRef: config.repo.baseBranch,
      nonInteractive: Boolean(opts.yes),
      noMcp: !opts.mcp,
      title: firstLine.replace(/^#+\s*/, "").slice(0, 72),
      prdSource: inRepo.startsWith("..") || isAbsolute(inRepo) ? undefined : inRepo,
    });
    copyFileSync(prd, join(featureDir(root, slug), "prd.md"));
    setLogFile(join(featureDir(root, slug), "run.log"));
    log.ok(`Feature ${c.bold(slug)} → ${join(KEEL_DIR, slug)}/`);
    await runPlan(config, state, root);
  });

program
  .command("answer")
  .argument("[name]", "feature name (defaults to the latest)")
  .option("-t, --text <answers>", "your answers, e.g. \"1. yes, use key 0  2. …\"")
  .option("-f, --file <path>", "read your answers from a file")
  .option("--assume", "let Keel assume and record every answer")
  .description("answer the questions `keel plan` asked when it had no terminal, then keep planning")
  .action(async (name: string | undefined, opts: { text?: string; file?: string; assume?: boolean }) => {
    const text = opts.file ? readFileSync(opts.file, "utf8") : (opts.text ?? null);
    if (!text && !opts.assume) throw new Error("Give your answers with --text or --file, or use --assume.");
    await answerQuestions(loadConfig(root), feature(name), root, opts.assume ? null : text);
  });

program
  .command("approve")
  .argument("<gate>", "the gate to approve: plan")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("open a gate after you've reviewed what Keel produced")
  .action((gate: string, name?: string) => {
    if (gate !== "plan") throw new Error(`Unknown gate "${gate}". v0 has one gate: plan.`);
    approvePlan(root, feature(name));
  });

program
  .command("build")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("builder ⇄ reviewer loop in a git worktree, until the reviewer passes")
  .action(async (name?: string) => {
    await runBuild(loadConfig(root), feature(name), root);
  });

program
  .command("pr")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("push the branch and open the PR (Keel does this, never the agents)")
  .action((name?: string) => openPr(root, feature(name)));

program
  .command("resume")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("continue from the last finished stage")
  .action(async (name?: string) => {
    const config = loadConfig(root);
    const state = feature(name);
    if (["new", "questions", "understood", "mapped", "sized", "designed"].includes(state.phase)) await runPlan(config, state, root);
    else if (state.phase === "approved") await runBuild(config, state, root);
    else if (state.phase === "built") log.gate(`Built. Run ${c.teal(`keel pr ${state.slug}`)}.`);
    else log.ok(`Done: ${state.prUrl ?? state.phase}`);
  });

program
  .command("status")
  .description("list features, where each one is, and what it has cost")
  .action(() => {
    const base = resolve(root, KEEL_DIR);
    if (!existsSync(base)) return log.step("No features yet.");
    let total = 0;
    for (const slug of readdirSync(base)) {
      if (!existsSync(join(base, slug, "state.json"))) continue;
      const s = loadState(root, slug);
      total += s.costUsd;
      console.log(`${c.bold(slug.padEnd(32))} ${s.phase.padEnd(12)} $${s.costUsd.toFixed(2).padStart(6)}  ${c.dim(s.prUrl ?? s.branch ?? "")}`);
    }
    console.log(c.dim(`${"total".padEnd(32)} ${"".padEnd(12)} $${total.toFixed(2).padStart(6)}`));
  });

program
  .command("replay")
  .argument("<prd>", "the PRD of a feature that already shipped")
  .requiredOption("--before <ref>", "commit just before the feature's work started")
  .requiredOption("--after <ref>", "commit or branch where the feature was finished")
  .option("-n, --name <slug>", "replay name")
  .option("--no-mcp", "use only built-in tools on the old checkout (avoids MCP leakage)")
  .option("--build", "also build it and compare the diff, not just the plan")
  .description("plan a shipped feature from its old code and score it against the real change")
  .action(async (prd: string, opts: { before: string; after: string; name?: string; mcp: boolean; build?: boolean }) => {
    const config = loadConfig(root);
    await runReplay(config, root, { prd, before: opts.before, after: opts.after, name: opts.name, noMcp: !opts.mcp, build: Boolean(opts.build) });
  });

program
  .command("update")
  .description(`update keel to the latest version on npm (${PACKAGE})`)
  .action(async () => {
    const latest = await latestVersion(5000);
    if (!latest) throw new Error("Couldn't get the latest version from npm. Install from GitHub instead: npm i -g github:garimatanejaa/keel");
    if (!newer(latest, VERSION)) return log.ok(`keel ${VERSION} is the latest.`);
    log.step(`Updating ${VERSION} → ${latest}`);
    const res = spawnSync("npm", ["install", "-g", `${PACKAGE}@latest`], { stdio: "inherit" });
    if (res.status !== 0) throw new Error("npm install failed. You may need: sudo npm i -g @garimatanejaa/keel@latest");
    log.ok(`keel ${latest} installed.`);
  });

program
  .parseAsync()
  .then(() => {
    const cmd = process.argv[2];
    if (cmd && !["update", "-V", "--version", "-h", "--help", "help"].includes(cmd)) return notifyIfOutdated(VERSION);
  })
  .catch((e: unknown) => {
    log.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
