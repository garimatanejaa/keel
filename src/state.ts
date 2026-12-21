import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Usage } from "./usage.js";

/**
 * Everything about a feature lives in .keel/<slug>/ as plain files:
 * prd.md, screens/ and screens.md (the design, if there is one), questions.md, spec.md,
 * impact-map.md/.json, sizing.md, design.md, review-<n>.json, state.json. No database: the folder is the database.
 */

export type Phase =
  | "new"
  | "questions" // asked, waiting for answers (typed in the terminal, or `keel answer`)
  | "answered"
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
  /** The commit the feature branch really started from. The base branch can move on while Keel builds. */
  baseSha?: string;
  title?: string;
  /** The PRD's path inside the repo, if it lives there. Agents may never edit it. */
  prdSource?: string;
  /** The design's pictures, as files in screens/. Every new session starts with them. */
  screens?: Array<{ name: string; file: string }>;
  /** Keel wrote prd.md itself, from the design, so the person is asked to check it. */
  prdDrafted?: boolean;
  /** sha256 of each plan file as Keel wrote it, to spot the person's edits at the gate. */
  planHashes?: Record<string, string>;
  /** Plan files the person edited before approving. Builder and reviewer are told design.md wins. */
  editedPlanFiles?: string[];
  /** Keel session per step ("prd", "questions", "spec", "map", "size", "design", "build"), for reuse. Kept in .keel/sessions/. */
  sessions?: Record<string, string>;
  /** The step that was cut short (budget, turns, a crash), so the next run carries on in its session. */
  interrupted?: string;
  /** The worktree is set up and its checks passed before any change. */
  prepared?: boolean;
  /** The last round the builder finished. Ahead of reviewRounds when the review is still to do. */
  builtRound?: number;
  /** git's hash of the worktree the last review saw, to notice whether anything changed since. */
  reviewedTree?: string;
  /** Set on replays: the shipped change to score the plan against. */
  replay?: { before: string; after: string; build: boolean };
  /** Cost and tokens for the whole feature, and per run. */
  usage?: Usage;
  runs?: Array<{ step: string; at: string; model?: string; turns: number; resumed: boolean; sessionId?: string } & Usage>;
  nonInteractive?: boolean;
  noMcp?: boolean;
}

export const KEEL_DIR = ".keel";
/** Folders in .keel/ that aren't features. */
const RESERVED = new Set(["sessions", "worktrees", "prompts"]);

export function featureDir(root: string, slug: string) {
  return join(root, KEEL_DIR, slug);
}

/** A name that's safe as a folder and as a git branch. */
export function slugify(text: string) {
  const slug = text
    .toLowerCase()
    .replace(/\.(md|markdown|txt)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  return RESERVED.has(slug) ? `${slug}-feature` : slug || "feature";
}

export function checkUnused(root: string, slug: string) {
  if (existsSync(join(featureDir(root, slug), "state.json"))) {
    throw new Error(`Feature "${slug}" already exists. Use \`keel resume ${slug}\` or pick another --name.`);
  }
}

export function createFeature(
  root: string,
  slug: string,
  extra: Pick<FeatureState, "repoPath" | "baseRef"> & Partial<FeatureState>,
): FeatureState {
  checkUnused(root, slug);
  mkdirSync(featureDir(root, slug), { recursive: true });
  const now = new Date().toISOString();
  const state: FeatureState = { slug, phase: "new", createdAt: now, updatedAt: now, costUsd: 0, reviewRounds: 0, ...extra };
  saveState(root, state);
  return state;
}

export function loadState(root: string, name: string): FeatureState {
  const file = join(featureDir(root, slugify(name)), "state.json");
  if (!existsSync(file)) throw new Error(`No feature "${name}" in ${KEEL_DIR}/. \`keel status\` lists them.`);
  return JSON.parse(readFileSync(file, "utf8"));
}

export function saveState(root: string, state: FeatureState) {
  state.updatedAt = new Date().toISOString();
  writeFileSync(join(featureDir(root, state.slug), "state.json"), JSON.stringify(state, null, 2) + "\n");
}

/** Every feature, the most recently touched first. */
export function listFeatures(root: string): FeatureState[] {
  const base = join(root, KEEL_DIR);
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((d) => existsSync(join(base, d, "state.json")))
    .map((d) => JSON.parse(readFileSync(join(base, d, "state.json"), "utf8")) as FeatureState)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The most recently touched feature, so `keel resume` works without a name. */
export function latestFeature(root: string): string {
  const [latest] = listFeatures(root);
  if (!latest) throw new Error("No features yet. Start one with `keel plan <prd.md or Figma link>`.");
  return latest.slug;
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
