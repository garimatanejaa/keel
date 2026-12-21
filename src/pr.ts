import { execFileSync } from "node:child_process";
import { Review, section, stripJson } from "./answers.js";
import { assertWorktree, git, hasChanges } from "./git.js";
import { c, log } from "./log.js";
import { hasArtifact, readArtifact } from "./state.js";
import { advance, type Run } from "./steps.js";

/** The PR: Keel pushes the branch and opens it, and only when the person runs `keel pr`. */

const MAX_BODY = 60_000; // GitHub's limit is 65,536 characters

export interface PrFacts {
  spec: string;
  design: string;
  impact: string;
  review: Review | null;
  rounds: number;
  checks: string[];
}

/** The plan lives in .keel/, which git ignores, so the PR carries what a reviewer needs from it. */
export function prBody({ spec, design, impact, review, rounds, checks }: PrFacts): string {
  const minor = review?.issues.filter((i) => i.severity === "minor") ?? [];
  const passed = `Keel's reviewer passed this after ${rounds} round${rounds === 1 ? "" : "s"}${checks.length ? `, with ${checks.map((x) => `\`${x}\``).join(" and ")} passing` : ""}.`;
  const details = (title: string, text: string) => (text.trim() ? `<details>\n<summary>${title}</summary>\n\n${text.trim()}\n\n</details>` : "");
  const parts = [
    section(spec, "Summary") || spec.split("\n").slice(0, 20).join("\n"),
    section(spec, "Acceptance criteria") && `## Acceptance criteria\n\n${section(spec, "Acceptance criteria")}`,
    `## Review\n\n${passed}${minor.length ? `\n\nMinor points it left open:\n${minor.map((i) => `- ${i.file ? `\`${i.file}\`: ` : ""}${i.comment}`).join("\n")}` : ""}`,
    section(spec, "Assumptions") && `## Assumptions\n\n${section(spec, "Assumptions")}`,
    details("Design", stripJson(design)),
    details("Impact map", impact),
    "Planned, built and reviewed with [Keel](https://github.com/garimatanejaa/keel).",
  ].filter(Boolean);
  // Drop the longest reference material first if it's all too much for one PR.
  while (parts.join("\n\n").length > MAX_BODY && parts.some((p) => p.startsWith("<details>"))) {
    parts.splice(parts.findLastIndex((p) => p.startsWith("<details>")), 1);
  }
  return parts.join("\n\n").slice(0, MAX_BODY);
}

const gh = (cwd: string, args: string[], input?: string) =>
  execFileSync("gh", args, { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();

function checkGh(cwd: string) {
  try {
    gh(cwd, ["auth", "status"]);
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(missing ? "`keel pr` needs the GitHub CLI: https://cli.github.com" : "The GitHub CLI isn't signed in. Run `gh auth login`, then `keel pr` again.");
  }
}

export function openPr(run: Run) {
  const { config, root, state } = run;
  if (state.replay) throw new Error(`"${state.slug}" is a replay of something that already shipped: there's no PR to open.`);
  if (state.phase === "pr-open") return log.ok(`The PR is already open: ${state.prUrl}`);
  if (state.phase !== "built" || !state.branch || !state.worktree) {
    throw new Error(`"${state.slug}" is at "${state.phase}". Run \`keel build\` until the reviewer passes.`);
  }
  const { branch, worktree } = state;
  log.stage("pr", branch);
  assertWorktree(config.repo.path, worktree, branch);
  checkGh(worktree);
  if (hasChanges(worktree, { untracked: true })) log.warn(`${worktree} has changes that aren't committed, so they won't be in the PR.`);

  git(worktree, ["push", "-u", "origin", branch]);
  const read = (name: string) => (hasArtifact(root, state.slug, name) ? readArtifact(root, state.slug, name) : "");
  const review = read(`review-${state.reviewRounds}.json`);
  const body = prBody({
    spec: read("spec.md"),
    design: read("design.md"),
    impact: read("impact-map.md"),
    review: review ? Review.parse(JSON.parse(review)) : null,
    rounds: state.reviewRounds,
    checks: [config.repo.lintCommand, config.repo.testCommand].filter((x) => x !== undefined),
  });
  state.prUrl = createPr(worktree, state.title ?? state.slug, body, state.baseRef.replace(/^origin\//, ""));
  advance(run, "pr-open");
  log.ok(`PR opened: ${c.bold(state.prUrl)}`);
}

function createPr(cwd: string, title: string, body: string, base: string): string {
  try {
    return gh(cwd, ["pr", "create", "--title", title, "--body-file", "-", "--base", base], body);
  } catch (e) {
    const stderr = String((e as { stderr?: string }).stderr ?? "");
    // Opened by an earlier run that stopped before it could write that down.
    if (/already exists/.test(stderr)) return gh(cwd, ["pr", "view", "--json", "url", "--jq", ".url"]);
    throw new Error(`The branch is pushed, but gh couldn't open the PR: ${stderr.trim() || (e as Error).message}`);
  }
}
