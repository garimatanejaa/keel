#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { Command } from "commander";
import { runBuild } from "./build.js";
import { clean } from "./clean.js";
import { loadConfig, modelFor } from "./config.js";
import { checkRepo, currentBranch, hasChanges } from "./git.js";
import { init } from "./init.js";
import { c, log, setLogFile } from "./log.js";
import { resolveModel } from "./models.js";
import { answerQuestions, approvePlan, runPlan, titleOf } from "./plan.js";
import { openPr } from "./pr.js";
import { continueReplay, runReplay } from "./replay.js";
import { loadDesign, readSources, saveDesign } from "./screens.js";
import { checkUnused, createFeature, featureDir, KEEL_DIR, latestFeature, listFeatures, loadState, saveState, slugify, type FeatureState } from "./state.js";
import type { Run } from "./steps.js";
import { latestVersion, newer, notifyIfOutdated, PACKAGE } from "./update.js";
import { add, cacheHitRate, pct, ZERO } from "./usage.js";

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

const MODEL_HELP = 'model for this run, "<provider>:<model>" (anthropic, openai or google), e.g. openai:gpt-6.2-sol';

/**
 * keel.config.json, with --model (or KEEL_MODEL) applied, and the model named once in the log.
 * A missing API key fails here, before any feature or stage is started.
 */
function config(opts: { model?: string }) {
  const cfg = loadConfig(root, { model: opts.model });
  resolveModel(modelFor(cfg));
  log.step(c.dim(`model: ${modelFor(cfg)}`));
  return cfg;
}

/** Everything a command that calls a model works on. */
const run = (name: string | undefined, opts: { model?: string }): Run => ({ config: config(opts), state: feature(name), root });

program
  .command("init")
  .description("write keel.config.json and conventions.md in this folder")
  .action(() => init(root));

program
  .command("plan")
  .argument("<source...>", "a PRD (markdown), a design (a Figma link in quotes, or an image), or both")
  .option("-n, --name <slug>", "feature name (defaults to the PRD's file name, or the screen's name)")
  .option("-y, --yes", "don't ask questions; Keel records its assumptions instead")
  .option("--no-mcp", "use only built-in tools on the local checkout")
  .option("-m, --model <model>", MODEL_HELP)
  .description("run Understand → Map → Size → Design, then stop at the plan gate. Given only a design, Keel writes the PRD first")
  .action(async (given: string[], opts: { name?: string; yes?: boolean; mcp: boolean; model?: string }) => {
    const cfg = config(opts);
    const sources = readSources(given);
    checkRepo(cfg.repo.path, cfg.repo.baseBranch);
    const prd = sources.find((s) => s.kind === "prd")?.path;
    const named = opts.name ?? (prd && basename(prd));
    if (named) checkUnused(root, slugify(named)); // before spending one of Figma's few reads
    const design = await loadDesign(sources);
    const slug = slugify(named ?? design?.title ?? "");
    const inRepo = prd ? relative(cfg.repo.path, resolve(prd)) : "..";
    const state = createFeature(root, slug, {
      repoPath: cfg.repo.path,
      baseRef: cfg.repo.baseBranch,
      nonInteractive: Boolean(opts.yes),
      noMcp: !opts.mcp,
      title: (prd ? titleOf(readFileSync(prd, "utf8")) : design?.title) ?? slug,
      prdSource: inRepo.startsWith("..") || isAbsolute(inRepo) ? undefined : inRepo,
    });
    setLogFile(join(featureDir(root, slug), "run.log"));
    log.ok(`Feature ${c.bold(slug)} → ${join(KEEL_DIR, slug)}/`);
    if (prd) copyFileSync(prd, join(featureDir(root, slug), "prd.md"));
    if (design) saveDesign(root, state, design);
    saveState(root, state);
    const branch = currentBranch(cfg.repo.path);
    if (branch !== cfg.repo.baseBranch || hasChanges(cfg.repo.path)) {
      log.warn(`Planning reads the files as they are now (${branch ?? "a detached commit"}${hasChanges(cfg.repo.path) ? ", with uncommitted changes" : ""}), but the build starts from ${cfg.repo.baseBranch}.`);
    }
    await runPlan({ config: cfg, state, root });
  });

program
  .command("answer")
  .argument("[name]", "feature name (defaults to the latest)")
  .option("-t, --text <answers>", "your answers, e.g. \"1. yes, use key 0  2. …\"")
  .option("-f, --file <path>", "read your answers from a file")
  .option("--assume", "let Keel assume and record every answer")
  .option("-m, --model <model>", MODEL_HELP)
  .description("answer the questions `keel plan` asked when it had no terminal, then keep planning")
  .action(async (name: string | undefined, opts: { text?: string; file?: string; assume?: boolean; model?: string }) => {
    const text = opts.file ? readFileSync(opts.file, "utf8") : (opts.text ?? null);
    if (!text && !opts.assume) throw new Error("Give your answers with --text or --file, or use --assume.");
    await answerQuestions(run(name, opts), opts.assume ? null : text);
  });

program
  .command("approve")
  .argument("<gate>", "the gate to approve: plan")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("open a gate after you've reviewed what Keel produced")
  .action((gate: string, name?: string) => {
    if (gate !== "plan") throw new Error(`Unknown gate "${gate}". There is one gate: plan.`);
    approvePlan(root, feature(name));
  });

program
  .command("build")
  .argument("[name]", "feature name (defaults to the latest)")
  .option("-m, --model <model>", MODEL_HELP)
  .option("--skip-baseline", "don't stop when the checks already fail before any change")
  .description("builder ⇄ reviewer loop in a git worktree, until the reviewer passes")
  .action(async (name: string | undefined, opts: { model?: string; skipBaseline?: boolean }) => {
    await runBuild(run(name, opts), opts);
  });

program
  .command("pr")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("push the branch and open the PR (Keel does this, never the agents)")
  .action((name?: string) => openPr({ config: loadConfig(root), state: feature(name), root }));

program
  .command("resume")
  .argument("[name]", "feature name (defaults to the latest)")
  .option("-m, --model <model>", MODEL_HELP)
  .description("continue from the last finished stage")
  .action(async (name: string | undefined, opts: { model?: string }) => {
    const current = run(name, opts);
    const { state } = current;
    if (state.replay) await continueReplay(current);
    else if (state.phase === "approved") await runBuild(current);
    else if (!["built", "pr-open"].includes(state.phase)) await runPlan(current);
    else if (state.phase === "built") log.gate(`Built. Run ${c.teal(`keel pr ${state.slug}`)}.`);
    else log.ok(`Done: ${state.prUrl ?? state.phase}`);
  });

program
  .command("status")
  .description("list features, where each one is, and what it has cost")
  .action(() => {
    const features = listFeatures(root);
    if (!features.length) return log.step("No features yet.");
    let total = ZERO;
    console.log(c.dim(`${"feature".padEnd(32)} ${"stage".padEnd(12)} ${"cost".padStart(7)}  ${"cached".padStart(6)}`));
    for (const s of features) {
      const u = s.usage ?? { ...ZERO, costUsd: s.costUsd };
      total = add(total, u);
      const cached = s.usage ? pct(cacheHitRate(u)).padStart(6) : "     –";
      console.log(`${c.bold(s.slug.padEnd(32))} ${s.phase.padEnd(12)} $${u.costUsd.toFixed(2).padStart(6)}  ${cached}  ${c.dim(s.prUrl ?? s.branch ?? "")}`);
    }
    console.log(c.dim(`${"total".padEnd(32)} ${"".padEnd(12)} $${total.costUsd.toFixed(2).padStart(6)}  ${pct(cacheHitRate(total)).padStart(6)}`));
  });

program
  .command("cost")
  .argument("[name]", "feature name (defaults to the latest)")
  .description("cost and prompt-cache use for each step of a feature")
  .action((name?: string) => {
    const s = loadState(root, name ?? latestFeature(root));
    const runs = s.runs ?? [];
    if (!runs.length) return log.step(`No cost recorded per step for "${s.slug}" (it ran before Keel 0.3). Total: $${s.costUsd.toFixed(2)}`);
    const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n)).padStart(7);
    console.log(c.dim(`${"step".padEnd(12)} ${"cost".padStart(7)} ${"input".padStart(7)} ${"cached".padStart(7)} ${"written".padStart(7)} ${"output".padStart(7)}  hit   turns`));
    for (const r of runs) {
      console.log(
        `${r.step.padEnd(12)} $${r.costUsd.toFixed(2).padStart(6)} ${k(r.input)} ${k(r.cacheRead)} ${k(r.cacheWrite)} ${k(r.output)}  ${pct(cacheHitRate(r)).padStart(4)}  ${String(r.turns).padStart(4)}${r.resumed ? c.dim("  ↺ reused session") : ""}${r.model ? c.dim(`  ${r.model}`) : ""}`,
      );
    }
    const t = s.usage ?? ZERO;
    console.log(c.bold(`${"total".padEnd(12)} $${t.costUsd.toFixed(2).padStart(6)} ${k(t.input)} ${k(t.cacheRead)} ${k(t.cacheWrite)} ${k(t.output)}  ${pct(cacheHitRate(t)).padStart(4)}`));
    console.log(c.dim("input = uncached input tokens · cached = read from the prompt cache · written = added to the cache"));
  });

program
  .command("clean")
  .argument("[name]", "feature name (defaults to the latest)")
  .option("-f, --force", "remove the worktree even if it has changes that aren't committed")
  .description("remove a feature's git worktree once you're done with it (its branch and plan stay)")
  .action((name: string | undefined, opts: { force?: boolean }) => clean({ config: loadConfig(root), state: feature(name), root }, opts));

program
  .command("replay")
  .argument("<prd>", "the PRD of a feature that already shipped")
  .requiredOption("--before <ref>", "commit just before the feature's work started")
  .requiredOption("--after <ref>", "commit or branch where the feature was finished")
  .option("-n, --name <slug>", "replay name")
  .option("--no-mcp", "use only built-in tools on the old checkout (avoids MCP leakage)")
  .option("--build", "also build it and compare the diff, not just the plan")
  .option("-m, --model <model>", MODEL_HELP)
  .description("plan a shipped feature from its old code and score it against the real change")
  .action(async (prd: string, opts: { before: string; after: string; name?: string; mcp: boolean; build?: boolean; model?: string }) => {
    await runReplay(config(opts), root, { prd, before: opts.before, after: opts.after, name: opts.name, noMcp: !opts.mcp, build: Boolean(opts.build) });
  });

program
  .command("update")
  .description(`update keel to the latest version on npm (${PACKAGE})`)
  .action(async () => {
    const latest = await latestVersion(5000);
    if (!latest) throw new Error("Couldn't get the latest version from npm. Check your connection, or install from source: https://github.com/garimatanejaa/keel#install");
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
    return cmd && !["update", "-V", "--version", "-h", "--help", "help"].includes(cmd) ? notifyIfOutdated(VERSION) : undefined;
  })
  .catch((e: unknown) => {
    log.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
