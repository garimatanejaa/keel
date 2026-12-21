import { copyFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { KeelConfig } from "./config.js";
import { runBuild } from "./build.js";
import { changedFiles, checkRepo, commitOf, ensureWorktree } from "./git.js";
import { ImpactMap, normalize, predictedFiles } from "./impact.js";
import { c, log, setLogFile } from "./log.js";
import { runPlan } from "./plan.js";
import { createFeature, featureDir, readArtifact, slugify, writeArtifact, type FeatureState } from "./state.js";
import { advance, type Run } from "./steps.js";
import { cacheHitRate, describe, pct, ZERO, type Usage } from "./usage.js";

/**
 * Replay: give Keel the PRD of a feature you already shipped, freeze the code at the
 * commit before work started, and compare Keel's plan (and optionally its diff)
 * with what the team actually changed. Every merged feature is a free test case.
 */

export interface ReplayOptions {
  prd: string;
  before: string;
  after: string;
  name?: string;
  noMcp: boolean;
  build: boolean;
}

interface Overlap {
  actual: number;
  predicted: number;
  hit: number;
  recall: number;
  precision: number;
  missed: string[];
  extra: string[];
}

function overlap(actual: string[], predicted: string[]): Overlap {
  const a = new Set(actual.map(normalize));
  const p = new Set(predicted.map(normalize));
  const hit = [...p].filter((f) => a.has(f));
  return {
    actual: a.size,
    predicted: p.size,
    hit: hit.length,
    recall: a.size ? hit.length / a.size : 0,
    precision: p.size ? hit.length / p.size : 0,
    missed: [...a].filter((f) => !p.has(f)),
    extra: [...p].filter((f) => !a.has(f)),
  };
}

/** Top-level folder as a stand-in for "service". Good enough for a monorepo or a single repo. */
const area = (f: string) => (f.includes("/") ? f.split("/")[0] : ".");

export async function runReplay(config: KeelConfig, root: string, opts: ReplayOptions) {
  const slug = slugify(opts.name ?? `replay-${basename(opts.prd)}`);
  checkRepo(config.repo.path, opts.before);
  checkRepo(config.repo.path, opts.after);
  const before = commitOf(config.repo.path, opts.before);

  if (!opts.noMcp && Object.keys(config.mcpServers).length > 0) {
    log.warn(
      "Your MCP servers probably index today's code, which already contains this feature. " +
        "Use --no-mcp unless they can answer for an older commit.",
    );
  }

  const baseWorktree = join(root, ".keel", "worktrees", `${slug}-base`);
  const state = createFeature(root, slug, {
    repoPath: baseWorktree,
    baseRef: before,
    nonInteractive: true,
    noMcp: opts.noMcp,
    title: slug,
    replay: { before, after: commitOf(config.repo.path, opts.after), build: opts.build },
  });
  copyFileSync(opts.prd, join(featureDir(root, slug), "prd.md"));
  setLogFile(join(featureDir(root, slug), "run.log"));
  log.stage("replay", `${opts.before} → ${opts.after}${opts.noMcp ? " · no MCP" : ""}`);
  await continueReplay({ config, state, root });
}

/** Plan (from wherever it stopped), score, and build if asked. `keel resume` lands here too. */
export async function continueReplay(run: Run) {
  const { config, state, root } = run;
  if (!state.replay) throw new Error(`"${state.slug}" isn't a replay.`);
  const { before, after, build } = state.replay;
  ensureWorktree(config.repo.path, state.repoPath, null, before);

  if (!["approved", "built"].includes(state.phase)) await runPlan(run);
  if (!["designed", "approved", "built"].includes(state.phase)) {
    log.warn(`Planning didn't finish, so there's nothing to score yet. Fix the cause and run \`keel resume ${state.slug}\`.`);
    return;
  }

  const actual = changedFiles(config.repo.path, before, after);
  const predicted = predictedFiles(ImpactMap.parse(JSON.parse(readArtifact(root, state.slug, "impact-map.json"))));
  const score: Score = {
    before,
    after,
    noMcp: Boolean(state.noMcp),
    files: overlap(actual, predicted),
    areas: overlap(actual.map(area), predicted.map(area)),
    costUsd: state.costUsd,
  };
  save(run, score); // the plan's score stands, whatever happens to the build

  if (build) {
    if (state.phase === "designed") {
      // Replays approve their own plan: there is no one to ask, and nothing is pushed.
      state.approvedAt = new Date().toISOString();
      advance(run, "approved");
    }
    if (state.phase !== "built") await runBuild(run);
    if (state.phase === "built" && state.worktree) {
      score.buildFiles = overlap(actual, changedFiles(state.worktree, before, "HEAD"));
      score.reviewRounds = state.reviewRounds;
    }
    save(run, score);
  }
  report(state, score);
}

interface Score {
  before: string;
  after: string;
  noMcp: boolean;
  files: Overlap;
  areas: Overlap;
  buildFiles?: Overlap;
  reviewRounds?: number;
  costUsd: number;
  usage?: Usage & { cacheHitRate: number };
}

function save({ root, state }: Run, score: Score) {
  score.costUsd = state.costUsd;
  if (state.usage) score.usage = { ...state.usage, cacheHitRate: Number(cacheHitRate(state.usage).toFixed(3)) };
  writeArtifact(root, state.slug, "score.json", JSON.stringify(score, null, 2));
}

function report(state: FeatureState, { files, areas, buildFiles }: Score) {
  log.ok(`Replay scored: ${c.bold(join(".keel", state.slug, "score.json"))}`);
  log.line(`  impact recall     ${pct(files.recall)}  (${files.hit} of ${files.actual} changed files predicted)`);
  log.line(`  impact precision  ${pct(files.precision)}  (${files.hit} of ${files.predicted} predicted files changed)`);
  log.line(`  area recall       ${pct(areas.recall)}  (${areas.hit} of ${areas.actual} top-level folders)`);
  if (buildFiles) log.line(`  build file recall ${pct(buildFiles.recall)}  after ${state.reviewRounds} review round(s)`);
  log.line(`  cost              ${describe(state.usage ?? ZERO)}`);
  if (files.missed.length) log.line(c.dim(`  missed: ${files.missed.slice(0, 8).join(", ")}${files.missed.length > 8 ? " …" : ""}`));
}
