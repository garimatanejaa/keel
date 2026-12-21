import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { extractJson, runStage, stripJson, type StageResult } from "./agent.js";
import { mcpHints, type KeelConfig, type StageName } from "./config.js";
import { ensureWorktree, git, runCheck, stagedDiff, type CheckResult } from "./git.js";
import { launchFor, sandboxAvailable } from "./sandbox.js";
import { DesignFiles, ImpactMap, mergeDesignFiles } from "./impact.js";
import { c, log } from "./log.js";
import { context, prompt } from "./prompts.js";
import { add, describe, ZERO } from "./usage.js";
import {
  featureDir,
  hasArtifact,
  readArtifact,
  saveState,
  writeArtifact,
  type FeatureState,
  type Phase,
} from "./state.js";

/**
 * The pipeline is ordinary code on purpose: stage order, the plan gate,
 * budgets and resume points never depend on what a model decides.
 *
 *   new → understood → mapped → sized → designed ◆ approved → built → pr-open
 */

/**
 * One system prompt for every stage, never varied: a stable prefix is what lets the prompt cache
 * serve it again. Each stage says its role and task in its own message instead.
 */
const SYSTEM =
  "You are part of Keel, a tool that takes a PRD to a reviewed pull request in stages. " +
  "Each message says which stage you are doing, what to produce and in what format. " +
  "Earlier messages in this conversation may come from earlier stages: use what you learned there, " +
  "but follow the current message's instructions and output format. " +
  "Be concrete and cite real files and symbols. Never invent code you have not looked at.";

class BudgetExceeded extends Error {}

/** Record what a run cost, remember its session for reuse, and enforce the budget. */
function charge(config: KeelConfig, state: FeatureState, result: StageResult, root: string, step: string) {
  if (result.sessionId) {
    state.sessions = { ...state.sessions, [step]: result.sessionId };
    state.sessionTotals = { ...state.sessionTotals, [result.sessionId]: result.totals };
  }
  state.usage = add(state.usage ?? ZERO, result.usage);
  state.costUsd = Number(state.usage.costUsd.toFixed(4));
  state.runs = [
    ...(state.runs ?? []),
    { step, at: new Date().toISOString(), model: result.model, turns: result.turns, resumed: result.resumed, sessionId: result.sessionId, ...result.usage },
  ];
  saveState(root, state);
  if (state.costUsd > config.budgets.maxCostUsd) {
    throw new BudgetExceeded(
      `Cost budget reached ($${state.costUsd.toFixed(2)} of $${config.budgets.maxCostUsd}). ` +
        `Raise budgets.maxCostUsd in keel.config.json and run \`keel resume\`.`,
    );
  }
}

function requireOk(stage: string, result: StageResult) {
  if (!result.ok) throw new Error(`${stage} stage did not finish (${result.error ?? "empty answer"}). Run \`keel resume\` to retry.`);
}

function advance(root: string, state: FeatureState, phase: Phase) {
  state.phase = phase;
  saveState(root, state);
}

/** Where to pick up a session from: its id and the totals already counted for it. */
function parentSession(config: KeelConfig, state: FeatureState, step: string | undefined) {
  const id = step && config.cache.reuseSessions ? state.sessions?.[step] : undefined;
  return id ? { resume: id, fork: true, baseline: state.sessionTotals?.[id] } : {};
}

function logRun(result: StageResult) {
  log.step(c.dim(`${result.turns} turns · ${describe(result.usage)}${result.resumed ? " · continued the previous stage's session" : ""}`));
}

/**
 * One planning stage. Each forks the previous stage's session (questions → spec → map → size →
 * design), so code the earlier stages read is still in context and served from the cache.
 * Forking, not continuing, keeps each stage's own session intact for a rerun.
 */
async function stage(
  step: string,
  name: StageName,
  parent: string | undefined,
  config: KeelConfig,
  state: FeatureState,
  root: string,
  role: string,
  promptName: string,
  parts: Parameters<typeof context>[0],
) {
  log.stage(name, role);
  const result = await runStage({
    stage: name,
    config,
    system: SYSTEM,
    prompt: prompt(root, promptName, { context: context(parts), mcp: mcpHints(config, name, { noMcp: state.noMcp }) }),
    cwd: state.repoPath,
    access: "read",
    noMcp: state.noMcp,
    ...parentSession(config, state, parent),
  });
  requireOk(name, result);
  charge(config, state, result, root, step);
  logRun(result);
  return result.text;
}

// ─── Plan: Understand → Map → Size → Design ────────────────────────────────

const PLAN_FILES = ["spec.md", "impact-map.md", "impact-map.json", "sizing.md", "design.md"];
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Write a plan file and remember its hash, so the gate can tell what the person edited. */
function writePlan(root: string, state: FeatureState, name: string, content: string) {
  writeArtifact(root, state.slug, name, content);
  state.planHashes = { ...state.planHashes, [name]: sha(readArtifact(root, state.slug, name)) };
  saveState(root, state);
}

/** What the builder and reviewer are told about which plan file wins. */
function precedence(state: FeatureState) {
  const edited = state.editedPlanFiles ?? [];
  const base =
    "design.md is the final word on how to build this. Where spec.md, impact-map.md or sizing.md disagree with design.md, follow design.md and don't report the difference as a problem.";
  return edited.length
    ? `${base} The person edited ${edited.join(", ")} after Keel wrote the plan, so those edits are deliberate decisions.`
    : base;
}

interface Question {
  question: string;
  why: string;
}

const assumeAll = (questions: Question[]) =>
  questions
    .map((q, i) => `${i + 1}. **${q.question}**\n   _Why:_ ${q.why}\n   _Answer:_ none available. State your assumption in the spec.`)
    .join("\n");

async function askQuestions(questions: Question[]): Promise<string> {
  if (questions.length === 0) return "_No open questions._";
  log.gate(`${questions.length} question(s) about the PRD. Press Enter to let Keel assume.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const out: string[] = [];
  try {
    for (const [i, q] of questions.entries()) {
      console.log(`\n  ${c.bold(`${i + 1}. ${q.question}`)}\n  ${c.dim(q.why)}`);
      const answer = (await rl.question(`  ${c.teal("›")} `)).trim();
      out.push(`${i + 1}. **${q.question}**\n   _Why:_ ${q.why}\n   _Answer:_ ${answer || "no answer: assume and say so in the spec."}`);
    }
  } finally {
    rl.close();
  }
  return out.join("\n");
}

async function writeSpec(config: KeelConfig, state: FeatureState, root: string, prd: string, answers: string) {
  writeArtifact(root, state.slug, "questions.md", `# Questions\n\n${answers}`);
  const spec = await stage("spec", "understand", "questions", config, state, root, "PRD analyst", "understand-spec", { prd, answers });
  writePlan(root, state, "spec.md", spec);
  advance(root, state, "understood");
}

/** `keel answer`: answers to questions asked without a terminal, then carry on planning. */
export async function answerQuestions(config: KeelConfig, state: FeatureState, root: string, text: string | null) {
  if (state.phase !== "questions") throw new Error(`"${state.slug}" isn't waiting for answers (it's at "${state.phase}").`);
  const questions: Question[] = JSON.parse(readArtifact(root, state.slug, "questions.json"));
  const listed = questions.map((q, i) => `${i + 1}. **${q.question}**\n   _Why:_ ${q.why}`).join("\n");
  const answers = text ? `${listed}\n\n## Answers from the person\n\n${text.trim()}\n\nAny question not answered above: assume, and say so in the spec.` : assumeAll(questions);
  try {
    await writeSpec(config, state, root, readArtifact(root, state.slug, "prd.md"), answers);
  } catch (e) {
    if (e instanceof BudgetExceeded) return log.warn(e.message);
    throw e;
  }
  await runPlan(config, state, root);
}

export async function runPlan(config: KeelConfig, state: FeatureState, root: string) {
  const prd = readArtifact(root, state.slug, "prd.md");
  try {
    if (state.phase === "new") {
      const raw = await stage("questions", "understand", undefined, config, state, root, "PRD analyst", "understand-questions", { prd });
      const questions = extractJson<{ questions: Question[] }>(raw).questions ?? [];
      writeArtifact(root, state.slug, "questions.json", JSON.stringify(questions, null, 2));
      if (questions.length > 0 && !state.nonInteractive && !process.stdin.isTTY) {
        // No terminal to ask in (e.g. run by the Claude Code plugin): hand the questions back and stop.
        advance(root, state, "questions");
        log.gate(`${questions.length} question(s) about the PRD, saved to ${join(featureDir(root, state.slug), "questions.json")}:`);
        questions.forEach((q, i) => log.line(`  ${i + 1}. ${q.question}\n     why: ${q.why}`));
        log.line(`\nAnswer with: keel answer ${state.slug} --text "1. … 2. …"   (or --file answers.md, or --assume)`);
        return;
      }
      const answers = state.nonInteractive ? assumeAll(questions) : await askQuestions(questions);
      await writeSpec(config, state, root, prd, answers);
    }
    if (state.phase === "questions") {
      log.warn(`Waiting for answers. Run \`keel answer ${state.slug} --text "…"\` (or --assume).`);
      return;
    }
    const spec = () => readArtifact(root, state.slug, "spec.md");

    if (state.phase === "understood") {
      const raw = await stage("map", "map", "spec", config, state, root, "impact mapper", "map", { prd, spec: spec() });
      const map = ImpactMap.parse(extractJson(raw));
      writePlan(root, state, "impact-map.md", stripJson(raw));
      writePlan(root, state, "impact-map.json", JSON.stringify(map, null, 2));
      const files = new Set(map.services.flatMap((s) => s.changes.map((ch) => ch.file)));
      log.step(`${map.services.length} service(s), ${files.size} file(s), ${map.migrations.length} migration(s)`);
      advance(root, state, "mapped");
    }
    const impact = () => readArtifact(root, state.slug, "impact-map.md") + "\n\n```json\n" + readArtifact(root, state.slug, "impact-map.json") + "```";

    if (state.phase === "mapped") {
      const sizing = await stage("size", "size", "map", config, state, root, "estimator", "size", { prd, spec: spec(), impact: impact() });
      writePlan(root, state, "sizing.md", sizing);
      advance(root, state, "sized");
    }

    if (state.phase === "sized") {
      const design = await stage("design", "design", "size", config, state, root, "tech designer", "design", {
        prd,
        spec: spec(),
        impact: impact(),
        sizing: readArtifact(root, state.slug, "sizing.md"),
      });
      writePlan(root, state, "design.md", stripJson(design));
      reconcileImpactMap(root, state, design);
      advance(root, state, "designed");
    }

    if (state.phase === "designed") {
      const dir = featureDir(root, state.slug);
      log.gate(`Plan ready in ${c.bold(dir)}  ${c.dim(`(${describe(state.usage ?? ZERO)})`)}`);
      console.log(`  Review spec.md, impact-map.md, sizing.md and design.md. Edit anything you disagree with.`);
      console.log(`  Then run ${c.teal(`keel approve plan ${state.slug}`)} and ${c.teal(`keel build ${state.slug}`)}.`);
    }
  } catch (e) {
    if (e instanceof BudgetExceeded) log.warn(e.message);
    else throw e;
  }
}

/** Add files the design plans to change but the impact map doesn't list, in both .json and .md. */
function reconcileImpactMap(root: string, state: FeatureState, designAnswer: string) {
  let files: DesignFiles["files"];
  try {
    files = DesignFiles.parse(extractJson(designAnswer)).files;
  } catch {
    log.warn("The design didn't end with its file list, so impact-map.json may miss files the design adds. Check it before approving.");
    return;
  }
  const current = ImpactMap.parse(JSON.parse(readArtifact(root, state.slug, "impact-map.json")));
  const { map, added, notInDesign } = mergeDesignFiles(current, files);
  if (added.length) {
    writePlan(root, state, "impact-map.json", JSON.stringify(map, null, 2));
    const md = readArtifact(root, state.slug, "impact-map.md");
    const lines = added.map((f) => `- \`${f}\`: ${files.find((d) => d.file.replace(/^\.\//, "") === f)?.reason || "see design.md"}`);
    writePlan(root, state, "impact-map.md", `${md.trimEnd()}\n\n## Added by design\n\nThe design plans these changes too; they weren't in the map above.\n\n${lines.join("\n")}\n`);
    log.step(`Design adds ${added.length} file(s) to the impact map: ${added.join(", ")}`);
  }
  if (notInDesign.length) log.step(c.dim(`In the impact map but not in the design: ${notInDesign.join(", ")}`));
}

export function approvePlan(root: string, state: FeatureState) {
  if (state.phase !== "designed") {
    throw new Error(`Nothing to approve: "${state.slug}" is at "${state.phase}". The plan gate opens after the design stage.`);
  }
  const edited = PLAN_FILES.filter((f) => {
    const was = state.planHashes?.[f];
    return was && hasArtifact(root, state.slug, f) && sha(readArtifact(root, state.slug, f)) !== was;
  });
  state.editedPlanFiles = edited;
  if (edited.length) {
    log.step(`You edited ${edited.join(", ")}. The builder and reviewer will treat design.md as the final word.`);
    if (edited.includes("impact-map.md") && !edited.includes("impact-map.json")) {
      log.warn("impact-map.md changed but impact-map.json didn't: `keel replay` scores the .json, so update it too.");
    }
  }
  state.approvedAt = new Date().toISOString();
  advance(root, state, "approved");
  log.ok(`Plan approved. Run ${c.teal(`keel build ${state.slug}`)}.`);
}

// ─── Build: Builder ⇄ Reviewer in a worktree ───────────────────────────────

interface ReviewIssue {
  file: string;
  line?: number;
  severity: "blocker" | "major" | "minor";
  comment: string;
}
interface Review {
  verdict: "pass" | "changes";
  summary: string;
  issues: ReviewIssue[];
}

function conventions(config: KeelConfig) {
  const file = resolve(config.root, config.conventions);
  return existsSync(file) ? readFileSync(file, "utf8") : "_No conventions.md yet. Follow the style of the surrounding code._";
}

function formatChecks(checks: Array<CheckResult | null>) {
  const ran = checks.filter((x): x is CheckResult => x !== null);
  if (ran.length === 0) return "_No test or lint command configured._";
  return ran.map((r) => `### \`${r.command}\`: ${r.ok ? "passed" : "FAILED"}\n\n\`\`\`\n${r.output.trim() || "(no output)"}\n\`\`\``).join("\n\n");
}

function formatIssues(review: Review | null) {
  if (!review) return "_First round: no review yet._";
  return review.issues.map((i) => `- [${i.severity}] ${i.file}${i.line ? `:${i.line}` : ""}: ${i.comment}`).join("\n") || "_None._";
}

export async function runBuild(config: KeelConfig, state: FeatureState, root: string) {
  if (!["approved", "built"].includes(state.phase)) {
    throw new Error(`"${state.slug}" is at "${state.phase}". Build needs an approved plan: \`keel approve plan ${state.slug}\`.`);
  }
  if (state.phase === "built") {
    log.ok(`Already built on ${state.branch}. Run \`keel pr ${state.slug}\` to open the PR.`);
    return;
  }

  const branch = state.branch ?? `keel/${state.slug}`;
  const worktree = state.worktree ?? join(root, ".keel", "worktrees", state.slug);
  ensureWorktree(config.repo.path, worktree, branch, state.baseRef);
  Object.assign(state, { branch, worktree });
  saveState(root, state);
  log.stage("build", `${branch} → ${worktree}`);
  const sandbox = config.build.sandbox === "off" ? null : sandboxAvailable();
  if (sandbox) log.step(`commands run in ${sandbox}: writes only inside the worktree, no credentials in the environment`);
  else if (config.build.sandbox === "required") throw new Error(launchErrorFor());
  else if (config.build.sandbox === "off") log.warn("build.sandbox is off: the builder's commands run unwrapped (still without credentials).");
  else log.warn("No OS sandbox here, so the builder's commands run unwrapped (still without credentials). On Linux, install bubblewrap; see Security model in the README.");

  const plan = {
    spec: readArtifact(root, state.slug, "spec.md"),
    impact: readArtifact(root, state.slug, "impact-map.md"),
    design: readArtifact(root, state.slug, "design.md"),
    conventions: conventions(config),
    precedence: precedence(state),
  };
  const protectedPaths = state.prdSource ? [join(worktree, state.prdSource)] : [];

  let review: Review | null = null;
  let lastChecks = "_No checks have run yet._";
  try {
    for (let round = state.reviewRounds + 1; round <= config.budgets.maxReviewRounds; round++) {
      log.stage(`builder · round ${round}`);
      const testCommand = config.repo.testCommand ?? "(none configured)";
      const fullPrompt = prompt(root, "build", {
        context: context(plan),
        precedence: plan.precedence,
        round: String(round),
        issues: formatIssues(review),
        testCommand,
        mcp: mcpHints(config, "build", { noMcp: state.noMcp }),
      });
      // Round 2+ continues the builder's own session: it keeps what it read and built, and the
      // plan is already in its (cached) context, so it only needs the review.
      const previous = round > 1 && config.cache.reuseSessions ? state.sessions?.build : undefined;
      const built = await runStage({
        stage: "build",
        config,
        system: SYSTEM,
        prompt: previous
          ? prompt(root, "build-followup", { round: String(round), issues: formatIssues(review), checks: lastChecks, precedence: plan.precedence, testCommand })
          : fullPrompt,
        freshPrompt: fullPrompt,
        ...(previous ? { resume: previous, fork: false, baseline: state.sessionTotals?.[previous] } : {}),
        cwd: worktree,
        access: "build",
        maxTurns: config.budgets.maxBuildTurns,
        noMcp: state.noMcp,
        protectedPaths,
      });
      charge(config, state, built, root, "build");
      logRun(built);
      if (!built.ok) log.warn(`Builder stopped early (${built.error}). Reviewing what it has so far.`);

      const checks = [runCheck(worktree, config.repo.lintCommand, config.build), runCheck(worktree, config.repo.testCommand, config.build)];
      const checksPassed = checks.every((r) => r === null || r.ok);
      lastChecks = formatChecks(checks);
      log.step(`checks: ${checksPassed ? c.green("passed") : c.red("failed")}`);
      const { diff, files } = stagedDiff(worktree, state.baseRef);
      if (files.length === 0) throw new Error("The builder made no changes. Check the plan and run `keel build` again.");

      log.stage(`reviewer · round ${round}`, `${files.length} file(s) changed`);
      const reviewed = await runStage({
        stage: "review",
        config,
        // Always a fresh session: the reviewer must never see the builder's reasoning.
        system: SYSTEM,
        prompt: prompt(root, "review", {
          context: context(plan),
          precedence: plan.precedence,
          diff: diff.length > 120_000 ? diff.slice(0, 120_000) + "\n…(diff truncated)" : diff,
          checks: lastChecks,
          mcp: mcpHints(config, "review", { noMcp: state.noMcp }),
        }),
        cwd: worktree,
        access: "read",
        noMcp: state.noMcp,
      });
      requireOk("review", reviewed);
      charge(config, state, reviewed, root, `review-${round}`);
      logRun(reviewed);
      review = extractJson<Review>(reviewed.text);
      writeArtifact(root, state.slug, `review-${round}.json`, JSON.stringify(review, null, 2));
      state.reviewRounds = round;
      saveState(root, state);

      const blockers = review.issues.filter((i) => i.severity !== "minor").length;
      log.step(`${review.verdict === "pass" ? c.green("pass") : c.amber("changes requested")}: ${review.summary} (${blockers} blocking)`);

      if (review.verdict === "pass" && checksPassed) {
        git(worktree, ["commit", "-m", `feat: ${state.title ?? state.slug}\n\nPlanned and built by Keel. Plan: .keel/${state.slug}/`]);
        advance(root, state, "built");
        log.ok(`Built and reviewed on ${c.bold(branch)} after ${round} round(s): ${describe(state.usage ?? ZERO)} so far.`);
        log.gate(`Look at the branch, then run ${c.teal(`keel pr ${state.slug}`)} to push it and open the PR.`);
        return;
      }
    }
    log.warn(
      `Reviewer still wants changes after ${config.budgets.maxReviewRounds} round(s). ` +
        `Changes are staged in ${worktree}. Fix them by hand, or raise budgets.maxReviewRounds and run \`keel build\` again.`,
    );
  } catch (e) {
    if (e instanceof BudgetExceeded) log.warn(e.message);
    else throw e;
  }
}

// ─── PR: Keel pushes and opens it, never the agents ────────────────────────

export function openPr(root: string, state: FeatureState) {
  if (state.phase !== "built" || !state.branch || !state.worktree) {
    throw new Error(`"${state.slug}" is at "${state.phase}". Run \`keel build\` until the reviewer passes.`);
  }
  log.stage("pr", state.branch);
  git(state.worktree, ["push", "-u", "origin", state.branch]);
  const spec = hasArtifact(root, state.slug, "spec.md") ? readArtifact(root, state.slug, "spec.md") : "";
  const body =
    `${spec.split("\n").slice(0, 40).join("\n")}\n\n---\n` +
    `Planned and built by Keel in ${state.reviewRounds} review round(s). Full plan: \`.keel/${state.slug}/\`.`;
  const url = execFileSync("gh", ["pr", "create", "--title", state.title ?? state.slug, "--body", body, "--base", state.baseRef], {
    cwd: state.worktree,
    encoding: "utf8",
  }).trim();
  state.prUrl = url;
  advance(root, state, "pr-open");
  log.ok(`PR opened: ${url}`);
}

/** The error launchFor gives when a sandbox is required but missing, raised before any model is paid for. */
function launchErrorFor(): string {
  try {
    launchFor(process.cwd(), "true", { sandbox: "required", network: true, passEnv: [] });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "build.sandbox is \"required\" but no sandbox is available.";
}
