import type { z } from "zod";
import { runStage, type StageResult } from "./agent.js";
import { readAnswer } from "./answers.js";
import type { KeelConfig, StageName } from "./config.js";
import { c, log } from "./log.js";
import type { ShellPolicy } from "./sandbox.js";
import { screenParts } from "./screens.js";
import { saveState, type FeatureState, type Phase } from "./state.js";
import type { Access } from "./tools.js";
import { add, describe, ZERO } from "./usage.js";

/** What every part of the pipeline works on: one feature, in one project. */
export interface Run {
  config: KeelConfig;
  state: FeatureState;
  root: string;
}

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

const CARRY_ON = "You were stopped before you finished. Carry on from where you left off, then give the complete answer the stage above asks for, in its format.";

/** Keel stopped on purpose, with everything saved: the budget is spent. Not a crash. */
export class BudgetReached extends Error {}

/** `keel` exits with this when it stopped before the work was done, so scripts can tell. 1 is an error. */
export const EXIT_STOPPED = 2;

/** Report a budget stop as what it is, and let anything else through. */
export async function untilBudget(work: () => Promise<void>) {
  try {
    await work();
  } catch (e) {
    if (!(e instanceof BudgetReached)) throw e;
    log.warn(e.message);
    process.exitCode = EXIT_STOPPED;
  }
}

export function advance({ root, state }: Run, phase: Phase) {
  state.phase = phase;
  saveState(root, state);
}

export interface Step {
  /** The step's name in state.json and `keel cost`: "map", "build", "review-2"… */
  name: string;
  stage: StageName;
  /** The full prompt, enough to do the step in a fresh session. */
  prompt: string;
  /**
   * The earlier step whose session this one goes on from. A fork (the default) leaves that session as
   * it was, for a rerun; `continue` adds to it.
   */
  from?: string;
  continue?: boolean;
  /** A shorter prompt for when `from`'s session really is there and already has the material. */
  followUp?: string;
  cwd: string;
  access: Access;
  maxTurns?: number;
  protectedPaths?: string[];
  shell?: ShellPolicy;
  /** Running out of turns is fine: use what's there. */
  partial?: boolean;
}

/**
 * Run one step: enforce the budget before and during it, record what it cost however it ended, and
 * remember its session. A step that was interrupted last time goes on from where it stopped.
 */
export async function runStep(run: Run, step: Step): Promise<StageResult> {
  const { config, state } = run;
  const left = config.budgets.maxCostUsd - state.costUsd;
  if (left <= 0) throw budgetReached(run);

  const session = (name: string | undefined) => (name && config.cache.reuseSessions ? state.sessions?.[name] : undefined);
  const interrupted = state.interrupted === step.name ? session(step.name) : undefined;
  const parent = session(step.from);
  const start = interrupted
    ? { resume: interrupted, fork: false, prompt: CARRY_ON }
    : parent
      ? { resume: parent, fork: !step.continue, prompt: step.followUp ?? step.prompt }
      : { prompt: step.prompt };

  const result = await runStage({
    stage: step.stage,
    config,
    system: SYSTEM,
    ...start,
    freshPrompt: step.prompt,
    opening: screenParts(run.root, state),
    cwd: step.cwd,
    access: step.access,
    maxTurns: step.maxTurns,
    maxCostUsd: left,
    noMcp: state.noMcp,
    protectedPaths: step.protectedPaths,
    shell: step.shell,
  });
  record(run, step.name, result);

  if (result.stopped === "budget") throw budgetReached(run);
  if (!result.ok && !(step.partial && result.stopped === "turns")) {
    throw new Error(`The ${step.name} step didn't finish: ${result.error ?? "it gave an empty answer"}. Run \`keel resume ${state.slug}\` to carry on.`);
  }
  return result;
}

/** Keep the books, whether the step finished or not: tokens spent on a failed step are still spent. */
function record({ state, root }: Run, step: string, result: StageResult) {
  if (result.sessionId) state.sessions = { ...state.sessions, [step]: result.sessionId };
  if (result.ok) state.interrupted = undefined;
  else if (result.sessionId) state.interrupted = step;
  state.usage = add(state.usage ?? ZERO, result.usage);
  state.costUsd = Number(state.usage.costUsd.toFixed(4));
  state.runs = [
    ...(state.runs ?? []),
    { step, at: new Date().toISOString(), model: result.model, turns: result.turns, resumed: result.resumed, sessionId: result.sessionId, ...result.usage },
  ];
  saveState(root, state);
  log.step(c.dim(`${result.turns} turn${result.turns === 1 ? "" : "s"} · ${describe(result.usage)}${result.resumed ? " · continued an earlier session" : ""}`));
}

const budgetReached = ({ config, state }: Run) =>
  new BudgetReached(
    `Cost budget reached: $${state.costUsd.toFixed(2)} of $${config.budgets.maxCostUsd}. Everything so far is saved. ` +
      `Raise budgets.maxCostUsd in keel.config.json and run \`keel resume ${state.slug}\`.`,
  );

/**
 * A step whose answer has to end in JSON of a given shape. If it doesn't, the agent is told what's
 * wrong and asked once more, in the same session: far cheaper than doing the step again.
 * `value` is null when the second try is no better.
 */
export async function runJsonStep<T>(run: Run, step: Step, schema: z.ZodType<T>): Promise<{ text: string; value: T | null; problem?: string }> {
  const first = await runStep(run, step);
  const answer = readAnswer(first.text, schema);
  if ("value" in answer) return { text: first.text, value: answer.value };

  log.warn(`Keel couldn't use the JSON in that answer (${answer.problem}). Asking for it again.`);
  const again = `Keel couldn't use the JSON at the end of your answer: ${answer.problem}.\n\nReply with only that JSON block, corrected, in the shape the stage asks for.`;
  const second = await runStep(run, { ...step, from: step.name, continue: true, followUp: again, prompt: `${step.prompt}\n\n${again}` });
  const retry = readAnswer(second.text, schema);
  if ("value" in retry) return { text: first.text, value: retry.value };
  return { text: first.text, value: null, problem: retry.problem };
}

/** The value of a JSON step the pipeline can't go on without. */
export function required<T>(name: string, answer: { value: T | null; problem?: string }): T {
  if (answer.value === null) throw new Error(`The ${name} step's answer had no usable JSON, twice (${answer.problem}). Run \`keel resume\` to try again, or pick another model with --model.`);
  return answer.value;
}
