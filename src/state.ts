import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Usage } from "./usage.js";

/**
 * Everything about a feature lives in .keel/<slug>/ as plain files:
 * prd.md, questions.md, spec.md, impact-map.md/.json, sizing.md, design.md,
 * review-<n>.json, state.json. No database: the folder is the database.
 */

export type Phase =
  | "new"
  | "questions" // waiting for `keel answer` (questions asked without a terminal, e.g. from the plugin)
  | "understood"
  | "mapped"
  | "sized"
  | "designed" // waiting for `keel approve plan`
  | "approved"
  | "built" // builder/reviewer loop passed
  | "pr-open";

export interface FeatureState {
  slug: string;
  phase: Phase;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  branch?: string;
  worktree?: string;
  prUrl?: string;
  costUsd: number;
  reviewRounds: number;
  /** Where planning stages read code from. Replays point this at an old checkout. */
  repoPath: string;
  /** The ref the feature branch starts from (config baseBranch, or a commit for replays). */
  baseRef: string;
  title?: string;
  /** The PRD's path inside the repo, if it lives there. Agents may never edit it. */
  prdSource?: string;
  /** sha256 of each plan file as Keel wrote it, to spot the person's edits at the gate. */
  planHashes?: Record<string, string>;
  /** Plan files the person edited before approving. Builder and reviewer are told design.md wins. */
  editedPlanFiles?: string[];
  /** Keel session per step ("questions", "spec", "map", "size", "design", "build"), for reuse. Kept in .keel/sessions/. */
  sessions?: Record<string, string>;
  /** Running totals Keel has counted per session id, the baseline when that session is resumed. */
  sessionTotals?: Record<string, Usage>;
  /** Cost and tokens for the whole feature, and per run. */
  usage?: Usage;
  runs?: Array<{ step: string; at: string; model?: string; turns: number; resumed: boolean; sessionId?: string } & Usage>;
  nonInteractive?: boolean;
  noMcp?: boolean;
}

export const KEEL_DIR = ".keel";

export function featureDir(root: string, slug: string) {
  return join(root, KEEL_DIR, slug);
}

export function slugify(text: string) {
  return (
    text
      .toLowerCase()
      .replace(/\.md$/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "feature"
  );
}

export function createFeature(
  root: string,
  slug: string,
  extra: Pick<FeatureState, "repoPath" | "baseRef"> & Partial<FeatureState>,
): FeatureState {
  const dir = featureDir(root, slug);
  if (existsSync(join(dir, "state.json"))) {
    throw new Error(`Feature "${slug}" already exists. Use \`keel resume ${slug}\` or pick another --name.`);
  }
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const state: FeatureState = { slug, phase: "new", createdAt: now, updatedAt: now, costUsd: 0, reviewRounds: 0, ...extra };
  saveState(root, state);
  return state;
}

export function loadState(root: string, slug: string): FeatureState {
  const file = join(featureDir(root, slug), "state.json");
  if (!existsSync(file)) throw new Error(`No feature "${slug}" in ${KEEL_DIR}/.`);
  return JSON.parse(readFileSync(file, "utf8"));
}

export function saveState(root: string, state: FeatureState) {
  state.updatedAt = new Date().toISOString();
  writeFileSync(join(featureDir(root, state.slug), "state.json"), JSON.stringify(state, null, 2) + "\n");
}

/** The most recently touched feature, so `keel resume` works without a name. */
export function latestFeature(root: string): string {
  const base = join(root, KEEL_DIR);
  if (!existsSync(base)) throw new Error("No features yet. Start one with `keel plan <prd.md>`.");
  const slugs = readdirSync(base).filter((d) => existsSync(join(base, d, "state.json")));
  if (slugs.length === 0) throw new Error("No features yet. Start one with `keel plan <prd.md>`.");
  return slugs.sort((a, b) => statSync(join(base, b, "state.json")).mtimeMs - statSync(join(base, a, "state.json")).mtimeMs)[0];
}

export function readArtifact(root: string, slug: string, name: string): string {
  const file = join(featureDir(root, slug), name);
  if (!existsSync(file)) throw new Error(`Missing ${name} for "${slug}".`);
  return readFileSync(file, "utf8");
}

export function writeArtifact(root: string, slug: string, name: string, content: string) {
  writeFileSync(join(featureDir(root, slug), name), content.endsWith("\n") ? content : content + "\n");
}

export function hasArtifact(root: string, slug: string, name: string) {
  return existsSync(join(featureDir(root, slug), name));
}
