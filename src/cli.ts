#!/usr/bin/env node
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Command } from "commander";
import { loadConfig } from "./config.js";
import { init } from "./init.js";
import { c, log } from "./log.js";
import { approvePlan, openPr, runBuild, runPlan } from "./pipeline.js";
import { runReplay } from "./replay.js";
import { createFeature, featureDir, KEEL_DIR, latestFeature, loadState, slugify } from "./state.js";

const root = process.cwd();
const program = new Command();

program.name("keel").description("PRD in, reviewed pull request out.").version("0.1.0");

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
    const state = createFeature(root, slug, {
      repoPath: config.repo.path,
      baseRef: config.repo.baseBranch,
      nonInteractive: Boolean(opts.yes),
      noMcp: !opts.mcp,
      title: firstLine.replace(/^#+\s*/, "").slice(0, 72),
    });
    copyFileSync(prd, join(featureDir(root, slug), "prd.md"));
    log.ok(`Feature ${c.bold(slug)} → ${join(KEEL_DIR, slug)}/`);
    await runPlan(config, state, root);
  });

program
  .command("approve")
  .argument("<gate>", "the gate to approve: plan")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("open a gate after you've reviewed what Keel produced")
  .action((gate: string, name?: string) => {
    if (gate !== "plan") throw new Error(`Unknown gate "${gate}". v0 has one gate: plan.`);
    approvePlan(root, loadState(root, name ?? latestFeature(root)));
  });

program
  .command("build")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("builder ⇄ reviewer loop in a git worktree, until the reviewer passes")
  .action(async (name?: string) => {
    const config = loadConfig(root);
    await runBuild(config, loadState(root, name ?? latestFeature(root)), root);
  });

program
  .command("pr")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("push the branch and open the PR (Keel does this, never the agents)")
  .action((name?: string) => openPr(root, loadState(root, name ?? latestFeature(root))));

program
  .command("resume")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("continue from the last finished stage")
  .action(async (name?: string) => {
    const config = loadConfig(root);
    const state = loadState(root, name ?? latestFeature(root));
    if (["new", "understood", "mapped", "sized", "designed"].includes(state.phase)) await runPlan(config, state, root);
    else if (state.phase === "approved") await runBuild(config, state, root);
    else if (state.phase === "built") log.gate(`Built. Run ${c.teal(`keel pr ${state.slug}`)}.`);
    else log.ok(`Done: ${state.prUrl ?? state.phase}`);
  });

program
  .command("status")
  .description("list features and where each one is")
  .action(() => {
    const base = resolve(root, KEEL_DIR);
    if (!existsSync(base)) return log.step("No features yet.");
    for (const slug of readdirSync(base)) {
      if (!existsSync(join(base, slug, "state.json"))) continue;
      const s = loadState(root, slug);
      console.log(`${c.bold(slug.padEnd(32))} ${s.phase.padEnd(12)} $${s.costUsd.toFixed(2).padStart(6)}  ${c.dim(s.prUrl ?? s.branch ?? "")}`);
    }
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

program.parseAsync().catch((e: unknown) => {
  log.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
