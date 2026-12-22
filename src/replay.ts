import { copyFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ensureChecksApproved } from "./checks.js";
import type { KeelConfig } from "./config.js";
import { changedFiles, ensureWorktree, git } from "./git.js";
import { ImpactMap, normalize, predictedFiles } from "./impact.js";
import { c, log, setLogFile } from "./log.js";
import { runBuild, runPlan } from "./pipeline.js";
import { cacheHitRate } from "./usage.js";
import { createFeature, featureDir, loadState, readArtifact, saveState, slugify, writeArtifact } from "./state.js";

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

const pct = (n: number) => `${Math.round(n * 100)}%`;

export async function runReplay(config: KeelConfig, root: string, opts: ReplayOptions) {
  if (opts.build) await ensureChecksApproved(config); // fail now, not after paying for the plan
  const slug = opts.name ?? `replay-${slugify(basename(opts.prd))}`;
  const before = git(config.repo.path, ["rev-parse", opts.before]);
  const baseWorktree = join(root, ".keel", "worktrees", `${slug}-base`);

  if (!opts.noMcp && Object.keys(config.mcpServers).length > 0) {
    log.warn(
      "Your MCP servers probably index today's code, which already contains this feature. " +
        "Use --no-mcp unless they can answer for an older commit.",
    );
  }

  ensureWorktree(config.repo.path, baseWorktree, null, before);
  const state = createFeature(root, slug, {
    repoPath: baseWorktree,
    baseRef: before,
    nonInteractive: true,
    noMcp: opts.noMcp,
    title: slug,
  });
  copyFileSync(opts.prd, join(featureDir(root, slug), "prd.md"));
  setLogFile(join(featureDir(root, slug), "run.log"));
  log.stage("replay", `${opts.before} → ${opts.after}${opts.noMcp ? " · no MCP" : ""}`);

  await runPlan(config, state, root);
  if (state.phase !== "designed") {
    log.warn("Planning didn't finish, so there's nothing to score yet. Fix the cause and run `keel resume`.");
    return;
  }

  const actual = changedFiles(config.repo.path, opts.before, opts.after);
  const map = ImpactMap.parse(JSON.parse(readArtifact(root, slug, "impact-map.json")));
  const predicted = predictedFiles(map);
  const score: Record<string, unknown> = {
    before: opts.before,
    after: opts.after,
    noMcp: opts.noMcp,
    files: overlap(actual, predicted),
    areas: overlap([...new Set(actual.map(area))], [...new Set(predicted.map(area))]),
  };

  if (opts.build) {
    // Replays approve their own plan: there is no one to ask, and nothing is pushed.
    state.phase = "approved";
    state.approvedAt = new Date().toISOString();
    saveState(root, state);
    await runBuild(config, state, root);
    const after = loadState(root, slug);
    if (after.phase === "built" && after.worktree) {
      const builtFiles = git(after.worktree, ["diff", "--name-only", `${before}..HEAD`]).split("\n").filter(Boolean);
      score.buildFiles = overlap(actual, builtFiles);
      score.reviewRounds = after.reviewRounds;
    }
  }
  score.costUsd = state.costUsd;
  if (state.usage) score.usage = { ...state.usage, cacheHitRate: Number(cacheHitRate(state.usage).toFixed(3)) };
  writeArtifact(root, slug, "score.json", JSON.stringify(score, null, 2));

  const files = score.files as Overlap;
  const areas = score.areas as Overlap;
  log.ok(`Replay scored: ${c.bold(join(".keel", slug, "score.json"))}`);
  console.log(`  impact recall     ${pct(files.recall)}  (${files.hit} of ${files.actual} changed files predicted)`);
  console.log(`  impact precision  ${pct(files.precision)}  (${files.hit} of ${files.predicted} predicted files changed)`);
  console.log(`  area recall       ${pct(areas.recall)}  (${areas.hit} of ${areas.actual} top-level folders)`);
  if (score.buildFiles) console.log(`  build file recall ${pct((score.buildFiles as Overlap).recall)}  after ${state.reviewRounds} review round(s)`);
  console.log(`  cost              $${state.costUsd.toFixed(2)}${state.usage ? `  (${Math.round(cacheHitRate(state.usage) * 100)}% of input from cache)` : ""}`);
  if (files.missed.length) console.log(c.dim(`  missed: ${files.missed.slice(0, 8).join(", ")}${files.missed.length > 8 ? " …" : ""}`));
}
