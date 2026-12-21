import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Questions, stripJson, type Question } from "./answers.js";
import { mcpHints, type StageName } from "./config.js";
import { DesignFiles, ImpactMap, mergeDesignFiles, normalize, predictedFiles } from "./impact.js";
import { c, log } from "./log.js";
import { context, prompt, type ContextParts } from "./prompts.js";
import { featureDir, hasArtifact, KEEL_DIR, readArtifact, saveState, writeArtifact, type FeatureState } from "./state.js";
import { advance, required, runJsonStep, runStep, untilBudget, type Run, type Step } from "./steps.js";
import { describe, ZERO } from "./usage.js";

/**
 * Planning: Understand → Map → Size → Design, then the gate. It's ordinary code on purpose: stage
 * order, the gate, budgets and resume points never depend on what a model decides.
 * A feature that starts from a design has no PRD yet, so Understand writes one first.
 *
 *   new → questions → answered → understood → mapped → sized → designed ◆ approved
 */

/** The name each planning step has in state.json and `keel cost`, in order. */
const ORDER = ["prd", "questions", "spec", "map", "size", "design"] as const;
type PlanStep = (typeof ORDER)[number];

/**
 * Each planning step forks the session of the one before it, so code an earlier stage read is still
 * in context and served from the cache.
 */
function planStep(run: Run, name: PlanStep, stage: StageName, role: string, promptName: string, parts: ContextParts): Step {
  const { config, state, root } = run;
  log.stage(stage, role);
  return {
    name,
    stage,
    from: ORDER[ORDER.indexOf(name) - 1],
    prompt: prompt(root, promptName, { context: context(parts), mcp: mcpHints(config, stage, { noMcp: state.noMcp }) }),
    cwd: state.repoPath,
    access: "read",
  };
}

export async function runPlan(run: Run) {
  await untilBudget(() => plan(run));
}

async function plan(run: Run) {
  const { state, root } = run;
  const read = (name: string) => readArtifact(root, state.slug, name);

  if (state.phase === "new" && !hasArtifact(root, state.slug, "prd.md")) {
    const draft = await runStep(run, planStep(run, "prd", "understand", "PRD writer", "understand-prd", {}));
    writeArtifact(root, state.slug, "prd.md", draft.text);
    state.prdDrafted = true;
    state.title = titleOf(draft.text) ?? state.title;
    saveState(root, state);
    log.step(`wrote the PRD: ${join(KEEL_DIR, state.slug, "prd.md")}`);
  }
  const prd = read("prd.md");

  if (state.phase === "new") {
    const asked = required("questions", await runJsonStep(run, planStep(run, "questions", "understand", "PRD analyst", "understand-questions", { prd }), Questions)).questions;
    const questions = state.prdDrafted && !state.nonInteractive ? [prdCheck(run), ...asked] : asked;
    writeArtifact(root, state.slug, "questions.json", JSON.stringify(questions, null, 2));
    if (questions.length === 0) answer(run, "_No open questions._");
    else if (state.nonInteractive) answer(run, assumeAll(questions));
    else advance(run, "questions");
  }

  if (state.phase === "questions") {
    const questions = askedQuestions(run);
    if (!process.stdin.isTTY) return handBack(run, questions);
    answer(run, await askQuestions(questions, state.slug));
  }

  if (state.phase === "answered") {
    const spec = await runStep(run, planStep(run, "spec", "understand", "PRD analyst", "understand-spec", { prd, answers: read("questions.md").replace(/^# Questions\n+/, "") }));
    writePlan(run, "spec.md", spec.text);
    advance(run, "understood");
  }

  if (state.phase === "understood") {
    const answered = await runJsonStep(run, planStep(run, "map", "map", "impact mapper", "map", { prd, spec: read("spec.md") }), ImpactMap);
    const map = required("map", answered);
    writePlan(run, "impact-map.md", stripJson(answered.text));
    writePlan(run, "impact-map.json", JSON.stringify(map, null, 2));
    log.step(`${map.services.length} service(s), ${predictedFiles(map).length} file(s), ${map.migrations.length} migration(s)`);
    advance(run, "mapped");
  }

  const impact = () => `${read("impact-map.md")}\n\n\`\`\`json\n${read("impact-map.json")}\`\`\``;

  if (state.phase === "mapped") {
    const sizing = await runStep(run, planStep(run, "size", "size", "estimator", "size", { prd, spec: read("spec.md"), impact: impact() }));
    writePlan(run, "sizing.md", sizing.text);
    advance(run, "sized");
  }

  if (state.phase === "sized") {
    const parts = { prd, spec: read("spec.md"), impact: impact(), sizing: read("sizing.md") };
    const design = await runJsonStep(run, planStep(run, "design", "design", "tech designer", "design", parts), DesignFiles);
    writePlan(run, "design.md", stripJson(design.text));
    if (design.value) addDesignFiles(run, design.value.files);
    else log.warn("The design didn't end with its file list, so impact-map.json may miss files the design adds. Check it before approving.");
    advance(run, "designed");
  }

  if (state.phase === "designed") {
    log.gate(`Plan ready in ${c.bold(featureDir(root, state.slug))}  ${c.dim(`(${describe(state.usage ?? ZERO)})`)}`);
    if (state.replay) return;
    log.line("  Review spec.md, impact-map.md, sizing.md and design.md. Edit anything you disagree with.");
    log.line(`  Then run ${c.teal(`keel approve plan ${state.slug}`)} and ${c.teal(`keel build ${state.slug}`)}.`);
  }
}

/** A document's first line of text, without its heading marks. */
export const titleOf = (markdown: string) => markdown.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim().slice(0, 72);

// ─── Questions ───────────────────────────────────────────────────────────────

/** Nobody has read a PRD that Keel wrote, so that's always the first question. */
const prdCheck = ({ state }: Run): Question => ({
  question: `Keel wrote the PRD from your design: ${join(KEEL_DIR, state.slug, "prd.md")}. Is anything in it wrong or missing? You can also edit the file.`,
  why: "Everything after this is built on it.",
});

const listed = (questions: Question[], answerFor: (i: number) => string) =>
  questions.map((q, i) => `${i + 1}. **${q.question}**\n   _Why:_ ${q.why}${answerFor(i) ? `\n   _Answer:_ ${answerFor(i)}` : ""}`).join("\n");

const assumeAll = (questions: Question[]) => listed(questions, () => "none available. State your assumption in the spec.");

const askedQuestions = ({ root, state }: Run): Question[] => JSON.parse(readArtifact(root, state.slug, "questions.json"));

/** Save the answers first: whatever happens next, nobody has to give them twice. */
function answer(run: Run, answers: string) {
  writeArtifact(run.root, run.state.slug, "questions.md", `# Questions\n\n${answers}`);
  advance(run, "answered");
}

async function askQuestions(questions: Question[], slug: string): Promise<string> {
  log.gate(`${questions.length} question(s) about the PRD. Press Enter to let Keel assume.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new AbortController();
  rl.once("close", () => closed.abort());
  const answers: string[] = [];
  try {
    for (const [i, q] of questions.entries()) {
      console.log(`\n  ${c.bold(`${i + 1}. ${q.question}`)}\n  ${c.dim(q.why)}`);
      answers.push((await rl.question(`  ${c.teal("›")} `, { signal: closed.signal })).trim());
    }
  } catch {
    throw new Error(`Stopped before every question was answered. The questions are saved: run \`keel resume ${slug}\` to answer them.`);
  } finally {
    rl.close();
  }
  return listed(questions, (i) => answers[i] || "no answer: assume and say so in the spec.");
}

/** No terminal to ask in (CI, or the Claude Code plugin): print the questions and stop. */
function handBack({ root, state }: Run, questions: Question[]) {
  log.gate(`${questions.length} question(s) about the PRD, saved to ${join(featureDir(root, state.slug), "questions.json")}:`);
  questions.forEach((q, i) => {
    log.line(`  ${i + 1}. ${q.question}\n     why: ${q.why}`);
  });
  log.line(`\nAnswer with: keel answer ${state.slug} --text "1. … 2. …"   (or --file answers.md, or --assume)`);
}

/** `keel answer`: answers to questions asked without a terminal (null: assume them all), then carry on planning. */
export async function answerQuestions(run: Run, text: string | null) {
  const { state } = run;
  if (state.phase !== "questions") throw new Error(`"${state.slug}" isn't waiting for answers (it's at "${state.phase}").`);
  const questions = askedQuestions(run);
  answer(
    run,
    text
      ? `${listed(questions, () => "")}\n\n## Answers from the person\n\n${text.trim()}\n\nAny question not answered above: assume, and say so in the spec.`
      : assumeAll(questions),
  );
  await runPlan(run);
}

// ─── The plan files and the gate ─────────────────────────────────────────────

const PLAN_FILES = ["spec.md", "impact-map.md", "impact-map.json", "sizing.md", "design.md"];
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Write a plan file and remember its hash, so the gate can tell what the person edited. */
function writePlan({ root, state }: Run, name: string, content: string) {
  writeArtifact(root, state.slug, name, content);
  state.planHashes = { ...state.planHashes, [name]: sha(readArtifact(root, state.slug, name)) };
  saveState(root, state);
}

/** Add files the design plans to change but the impact map doesn't list, in both .json and .md. */
function addDesignFiles(run: Run, files: DesignFiles["files"]) {
  const { root, state } = run;
  const current = ImpactMap.parse(JSON.parse(readArtifact(root, state.slug, "impact-map.json")));
  const { map, added, notInDesign } = mergeDesignFiles(current, files);
  if (added.length) {
    writePlan(run, "impact-map.json", JSON.stringify(map, null, 2));
    const lines = added.map((f) => `- \`${f}\`: ${files.find((d) => normalize(d.file) === f)?.reason || "see design.md"}`);
    const md = readArtifact(root, state.slug, "impact-map.md").trimEnd();
    writePlan(run, "impact-map.md", `${md}\n\n## Added by design\n\nThe design plans these changes too; they weren't in the map above.\n\n${lines.join("\n")}\n`);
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
  state.phase = "approved";
  saveState(root, state);
  log.ok(`Plan approved. Run ${c.teal(`keel build ${state.slug}`)}.`);
}
