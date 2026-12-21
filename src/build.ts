import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Review } from "./answers.js";
import { CONFIG_FILE, mcpHints, type KeelConfig } from "./config.js";
import { assertWorktree, checkIdentity, checkRepo, ensureWorktree, git, moveUnstarted, restoreFile, runCheck, stagedDiff, type CheckResult } from "./git.js";
import { c, log } from "./log.js";
import { looksSecret } from "./paths.js";
import { context, prompt } from "./prompts.js";
import { sandboxStatus, type ShellPolicy } from "./sandbox.js";
import { hasArtifact, readArtifact, saveState, writeArtifact, type FeatureState } from "./state.js";
import { advance, EXIT_STOPPED, required, runJsonStep, runStep, untilBudget, type Run } from "./steps.js";
import { describe, ZERO } from "./usage.js";

/**
 * Building: builder ⇄ reviewer in a git worktree, with the repo's own lint and tests in between,
 * until the reviewer passes and the checks are green. Then Keel commits. The agents never do.
 */

export interface BuildOptions {
  /** Build even though the checks already fail without any change. */
  skipBaseline?: boolean;
}

export async function runBuild(run: Run, opts: BuildOptions = {}) {
  const { state } = run;
  if (state.phase === "built") {
    log.ok(`Already built on ${state.branch}. Run \`keel pr ${state.slug}\` to open the PR.`);
    return;
  }
  if (state.phase !== "approved") {
    throw new Error(`"${state.slug}" is at "${state.phase}". Build needs an approved plan: \`keel approve plan ${state.slug}\`.`);
  }
  await untilBudget(() => build(run, opts));
}

async function build(run: Run, opts: BuildOptions) {
  const { config, state, root } = run;
  const { worktree, branch, baseSha } = openWorktree(run);
  log.stage("build", `${branch} → ${worktree}`);
  const shell = shellPolicy(config, worktree);
  await prepare(run, worktree, shell, opts);

  const plan = {
    spec: readArtifact(root, state.slug, "spec.md"),
    impact: readArtifact(root, state.slug, "impact-map.md"),
    design: readArtifact(root, state.slug, "design.md"),
    conventions: conventions(config),
  };
  const say = precedence(state);
  const hints = (stage: "build" | "review") => mcpHints(config, stage, { noMcp: state.noMcp });
  const { maxReviewRounds, maxBuildTurns } = config.budgets;

  // Pick up where the last run stopped: the latest review and check results are on disk.
  let issues = state.reviewRounds > 0 ? formatIssues(loadReview(run, state.reviewRounds)) : "_First round: no review yet._";
  let checked = hasArtifact(root, state.slug, "checks.md") ? readArtifact(root, state.slug, "checks.md") : "_No checks have run yet._";
  if (state.reviewRounds >= maxReviewRounds && (state.builtRound ?? 0) <= state.reviewRounds) {
    log.step("The builder has no rounds left, so Keel checks and reviews the worktree as it is now.");
    state.builtRound = state.reviewRounds + 1;
  }

  for (let round = state.reviewRounds + 1; round <= maxReviewRounds || state.builtRound === round; round++) {
    if (state.builtRound !== round) {
      log.stage(`builder · round ${round}`);
      const vars = { precedence: say, round: String(round), issues, checks: checked, testCommand: config.repo.testCommand ?? "(none configured)" };
      await runStep(run, {
        name: "build",
        stage: "build",
        prompt: prompt(root, "build", { ...vars, context: context(plan), mcp: hints("build") }),
        // Round 2+ continues the builder's own session: it keeps what it read and built, and the plan
        // is already in its (cached) context, so it only needs the review.
        ...(round > 1 ? { from: "build", continue: true, followUp: prompt(root, "build-followup", vars) } : {}),
        cwd: worktree,
        access: "build",
        maxTurns: maxBuildTurns,
        partial: true,
        shell,
        protectedPaths: state.prdSource ? [join(worktree, state.prdSource)] : [],
      });
      state.interrupted = undefined; // out of turns: the reviewer looks at what's there
      state.builtRound = round;
      saveState(root, state);
    }

    // The builder's commands could have touched anything in this folder: check before running git in it.
    assertWorktree(config.repo.path, worktree, branch);
    if (state.prdSource && restoreFile(worktree, baseSha, state.prdSource)) log.warn(`The builder changed the PRD (${state.prdSource}). Keel put it back.`);
    const checks = [await runCheck(worktree, config.repo.lintCommand, shell), await runCheck(worktree, config.repo.testCommand, shell)].filter((r) => r !== null);
    const checksPassed = checks.every((r) => r.ok);
    checked = formatChecks(checks);
    writeArtifact(root, state.slug, "checks.md", checked);
    log.step(`checks: ${checks.length === 0 ? "none configured" : checksPassed ? c.green("passed") : c.red(`failed (${checks.filter((r) => !r.ok).map((r) => r.command).join(", ")})`)}`);

    assertWorktree(config.repo.path, worktree, branch);
    const { diff, files, stat } = stagedDiff(worktree, baseSha);
    if (files.length === 0) {
      state.builtRound = undefined;
      saveState(root, state);
      throw new Error("The builder made no changes. Check the plan and run `keel build` again.");
    }
    const tree = git(worktree, ["write-tree"]);
    if (round > maxReviewRounds && tree === state.reviewedTree) {
      return stopped(run, "Nothing changed since the last review.", worktree);
    }

    log.stage(`reviewer · round ${round}`, `${files.length} file(s) changed`);
    // A review that was cut short starts over: the worktree may have changed since.
    if (state.interrupted === `review-${round}`) state.interrupted = undefined;
    const review = required(
      "review",
      await runJsonStep(
        run,
        {
          // No `from`: always a fresh session, so the reviewer never sees the builder's reasoning.
          name: `review-${round}`,
          stage: "review",
          prompt: prompt(root, "review", { context: context(plan), precedence: say, diff: diffForReview(diff, stat), checks: checked, mcp: hints("review") }),
          cwd: worktree,
          access: "read",
        },
        Review,
      ),
    );
    writeArtifact(root, state.slug, `review-${round}.json`, JSON.stringify(review, null, 2));
    issues = formatIssues(review);
    state.reviewRounds = round;
    state.reviewedTree = tree;
    saveState(root, state);

    // The verdict is the reviewer's, but the rule is Keel's: a "pass" that lists a blocker isn't one.
    const blocking = review.issues.filter((i) => i.severity !== "minor").length;
    const passed = review.verdict === "pass" && blocking === 0;
    log.step(`${passed ? c.green("pass") : c.amber("changes requested")}: ${review.summary} (${blocking} blocking)`);

    if (passed && checksPassed) {
      git(worktree, ["commit", "-m", `feat: ${state.title ?? state.slug}\n\nPlanned, built and reviewed with Keel in ${round} round${round === 1 ? "" : "s"}.`]);
      advance(run, "built");
      log.ok(`Built and reviewed on ${c.bold(branch)} after ${round} round(s): ${describe(state.usage ?? ZERO)} so far.`);
      if (!state.replay) log.gate(`Look at the branch, then run ${c.teal(`keel pr ${state.slug}`)} to push it and open the PR.`);
      return;
    }
  }

  stopped(run, `Not passed after ${state.reviewRounds} round(s).`, worktree);
}

/** No more rounds: say where the work is and how to go on. */
function stopped({ state, root }: Run, why: string, worktree: string) {
  state.builtRound = undefined;
  saveState(root, state);
  log.warn(why);
  log.line(`  The changes are staged in ${worktree}`);
  log.line(`  The last review is ${join(".keel", state.slug, `review-${state.reviewRounds}.json`)}`);
  log.line("  Fix them by hand and run `keel build` again to have them reviewed, or raise budgets.maxReviewRounds to give the builder another round.");
  process.exitCode = EXIT_STOPPED;
}

/** The feature's worktree and branch, made on the first build and reused after that. */
function openWorktree({ config, state, root }: Run) {
  const repo = config.repo.path;
  checkRepo(repo, state.baseRef);
  checkIdentity(repo);
  const branch = state.branch ?? `keel/${state.slug}`;
  const worktree = state.worktree ?? join(root, ".keel", "worktrees", state.slug);
  if (ensureWorktree(repo, worktree, branch, state.baseRef)) {
    // A new folder has none of an earlier build's changes, so nothing it counted still holds.
    Object.assign(state, { reviewRounds: 0, builtRound: undefined, reviewedTree: undefined, prepared: false, interrupted: undefined, baseSha: undefined });
  }
  assertWorktree(repo, worktree, branch);
  if (!state.prepared && state.baseSha) {
    // Nothing is built yet, so start from where the base branch is now: its failing tests may just have been fixed.
    moveUnstarted(worktree, state.baseSha, state.baseRef);
    state.baseSha = undefined;
  }
  const baseSha = state.baseSha ?? git(worktree, ["merge-base", state.baseRef, "HEAD"]);
  Object.assign(state, { branch, worktree, baseSha });
  saveState(root, state);
  return { branch, worktree, baseSha };
}

/** How the builder's commands run: config.build, plus this project's own secrets hidden. Says once what that means here. */
function shellPolicy(config: KeelConfig, worktree: string): ShellPolicy {
  const secrets = [...new Set([config.root, config.repo.path])].flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => looksSecret(f) || f === CONFIG_FILE)
      .map((f) => join(dir, f)),
  );
  const policy: ShellPolicy = { ...config.build, hide: secrets };
  const { sandbox, reason } = sandboxStatus(worktree, policy);
  if (sandbox) {
    log.step(`commands run in ${sandbox}: they can write only to the worktree, temp folders and package caches, and can't read credentials`);
    return policy;
  }
  if (policy.sandbox === "required") throw new Error(`build.sandbox is "required", but ${reason}.`);
  log.warn(`No OS sandbox: ${reason}. The builder's commands run unwrapped, though still without credentials in their environment.`);
  if (!policy.network) log.warn("build.network is false, but without a sandbox Keel can't cut the network.");
  return policy;
}

/**
 * Get a new worktree ready, before paying for a build: run the setup command, then the checks as they
 * are. If they already fail, the builder could never get them to pass, and every round would be wasted.
 */
async function prepare(run: Run, worktree: string, shell: ShellPolicy, opts: BuildOptions) {
  const { config, state, root } = run;
  const { setupCommand, lintCommand, testCommand } = config.repo;
  if (state.prepared) return;
  if (setupCommand) {
    log.step(`setup: ${setupCommand}`);
    const setup = await runCheck(worktree, setupCommand, shell);
    if (setup && !setup.ok) throw new Error(`The setup command failed in the new worktree (\`${setupCommand}\`):\n${setup.output.trim()}\nFix repo.setupCommand in ${CONFIG_FILE} and run \`keel build\` again.`);
  }
  if (!opts.skipBaseline) {
    for (const command of [lintCommand, testCommand]) {
      const result = await runCheck(worktree, command, shell);
      if (!result || result.ok) continue;
      throw new Error(
        `\`${command}\` already fails on ${state.baseRef}, before any change, so no build could pass:\n${result.output.trim()}\n` +
          `Fix it on ${state.baseRef}${setupCommand ? "" : ", or set repo.setupCommand if the worktree needs an install first"}, then run \`keel build\` again (--skip-baseline builds anyway).`,
      );
    }
    if (lintCommand || testCommand) log.step(`checks pass on ${state.baseRef} before any change`);
  }
  state.prepared = true;
  saveState(root, state);
}

// ─── What the agents are told ────────────────────────────────────────────────

/** Which plan file wins. */
function precedence(state: FeatureState) {
  const edited = state.editedPlanFiles ?? [];
  const base =
    "design.md is the final word on how to build this. Where spec.md, impact-map.md or sizing.md disagree with design.md, follow design.md and don't report the difference as a problem.";
  return edited.length ? `${base} The person edited ${edited.join(", ")} after Keel wrote the plan, so those edits are deliberate decisions.` : base;
}

function conventions(config: KeelConfig) {
  const file = resolve(config.root, config.conventions);
  return existsSync(file) ? readFileSync(file, "utf8") : "_No conventions.md yet. Follow the style of the surrounding code._";
}

function formatChecks(checks: CheckResult[]) {
  if (checks.length === 0) return "_No test or lint command configured._";
  return checks.map((r) => `### \`${r.command}\`: ${r.ok ? "passed" : "FAILED"}\n\n\`\`\`\n${r.output.trim() || "(no output)"}\n\`\`\``).join("\n\n");
}

function loadReview({ root, state }: Run, round: number): Review | null {
  const name = `review-${round}.json`;
  return hasArtifact(root, state.slug, name) ? Review.parse(JSON.parse(readArtifact(root, state.slug, name))) : null;
}

function formatIssues(review: Review | null) {
  if (!review) return "_The last review is missing. Check the work against the plan yourself._";
  const lines = review.issues.map((i) => `- [${i.severity}] ${i.file}${i.line ? `:${i.line}` : ""}: ${i.comment}`);
  return [review.summary, ...lines].filter(Boolean).join("\n") || "_None._";
}

const MAX_DIFF = 120_000;

/** The diff, whole files at a time up to a limit. Files that don't fit are named, so the reviewer reads them itself. */
export function diffForReview(diff: string, stat: string, max = MAX_DIFF): string {
  const files = diff.split(/^(?=diff --git )/m).filter(Boolean);
  const shown: string[] = [];
  const left: string[] = [];
  let size = 0;
  for (const file of files) {
    if (size + file.length <= max) {
      shown.push(file);
      size += file.length;
    } else left.push(file.match(/^diff --git a\/.* b\/(.*)$/m)?.[1] ?? "a file");
  }
  const note = left.length ? `\n\nToo long to show here. Read these in the worktree before you decide: ${left.join(", ")}` : "";
  return `${stat}\n\n${shown.join("").trimEnd()}${note}`;
}
