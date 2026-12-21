import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APICallError, isStepCount, ToolLoopAgent, wrapLanguageModel, type ModelMessage, type ToolSet, type UserContent } from "ai";
import { mcpServersFor, modelFor, type KeelConfig, type StageName } from "./config.js";
import { log } from "./log.js";
import { connectMcp } from "./mcp.js";
import { cacheOptions, maxOutputTokens, priceFor, resolveModel, type ResolvedModel } from "./models.js";
import type { ShellPolicy } from "./sandbox.js";
import { localTools, type Access } from "./tools.js";
import { add, fromTokens, ZERO, type Usage } from "./usage.js";

/**
 * One Keel stage = one tool loop on Vercel's AI SDK (ToolLoopAgent), on whichever model the run uses.
 * Keel decides which tools a stage gets; the model never decides that itself.
 *
 *   read   — planning stages and the reviewer: look, never touch
 *   build  — the builder: may edit files and run commands inside its worktree only
 */
export interface StageRun {
  stage: StageName;
  config: KeelConfig;
  system: string;
  prompt: string;
  /** Put ahead of the prompt when a session starts (the design's screens). A continued session has it already. */
  opening?: Exclude<UserContent, string>;
  cwd: string;
  access: Access;
  maxTurns?: number;
  /** What this run may still spend. It stops after the request that reaches it. */
  maxCostUsd?: number;
  noMcp?: boolean;
  /** How the builder's commands run, when it isn't exactly config.build. */
  shell?: ShellPolicy;
  /** Absolute paths no tool may edit, whatever the stage (e.g. the PRD). */
  protectedPaths?: string[];
  /**
   * Session reuse: continue (or fork) an earlier session, so the conversation it had (the files it
   * already read) is sent again as a cacheable prefix instead of being read again.
   */
  resume?: string;
  fork?: boolean;
  /** The prompt to use if the session can't be resumed and Keel starts a fresh one instead. */
  freshPrompt?: string;
}

export interface StageResult {
  ok: boolean;
  text: string;
  /** What this run's own requests used. A resumed session isn't charged again for its past. */
  usage: Usage;
  /** Set whenever at least one request went through, so even a run that failed halfway can be continued. */
  sessionId?: string;
  /** True when an earlier session was continued or forked. */
  resumed: boolean;
  turns: number;
  /** The model the stage ran on, "<provider>:<model>". */
  model: string;
  /** Why it ended early: a limit of Keel's, or an error. */
  stopped?: "turns" | "budget" | "error";
  error?: string;
}

// ─── Sessions: a stage's conversation, kept as plain JSON in .keel/sessions/ ───

interface SavedSession {
  id: string;
  model: string;
  messages: ModelMessage[];
}

const sessionFile = (root: string, id: string) => join(root, ".keel", "sessions", `${id}.json`);

function loadSession(root: string, id: string): SavedSession | null {
  const file = sessionFile(root, id);
  if (!/^[\w-]+$/.test(id) || !existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as SavedSession;
}

function saveSession(root: string, session: SavedSession) {
  mkdirSync(join(root, ".keel", "sessions"), { recursive: true });
  writeFileSync(sessionFile(root, session.id), JSON.stringify(session));
}

function describeToolUse(name: string, input: Record<string, unknown>): string {
  const pick = input.file_path ?? input.pattern ?? input.command ?? input.path ?? "";
  const short = String(pick).replace(/\s+/g, " ").slice(0, 100);
  return short ? `${name} ${short}` : name;
}

/** Name each tool call in the log as it runs, so a "blocked" line lands right under its call. */
function logged(tools: ToolSet): ToolSet {
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const execute = t.execute;
    out[name] = execute
      ? {
          ...t,
          execute: (input: unknown, options: Parameters<typeof execute>[1]) => {
            log.tool(describeToolUse(name, (input ?? {}) as Record<string, unknown>));
            return execute(input, options);
          },
        }
      : t;
  }
  return out;
}

/**
 * Run a stage. If it was meant to resume a session that can't be used (deleted, another machine,
 * another model, or the provider refused the history), start a fresh session with the full prompt.
 */
export async function runStage(run: StageRun): Promise<StageResult> {
  if (!run.resume) return runOnce(run);
  try {
    const result = await runOnce(run);
    if (result.ok || result.turns > 0) return result;
    log.warn(`Couldn't continue the earlier session (${result.error ?? "no answer"}); starting a fresh one.`);
  } catch (e) {
    log.warn(`Couldn't continue the earlier session (${e instanceof Error ? e.message : String(e)}); starting a fresh one.`);
  }
  return runOnce({ ...run, resume: undefined, fork: undefined, prompt: run.freshPrompt ?? run.prompt });
}

/** The AI SDK's own warnings (a setting a model doesn't support), once each and in Keel's log. */
const warned = new Set<string>();
globalThis.AI_SDK_LOG_WARNINGS = ({ warnings, model }) => {
  for (const w of warnings) {
    const text = `${model}: ${"message" in w && w.message ? w.message : `"${"feature" in w ? w.feature : w.type}" ${("details" in w && w.details) || "isn't supported"}`}`;
    if (!warned.has(text)) log.warn(text);
    warned.add(text);
  }
};

const warnedNoPrice = new Set<string>();

/** Rate limits are normal in a long run: wait them out instead of losing the stage. */
const MAX_RETRIES = 5;

/**
 * The AI SDK waits and retries on its own, without a word. It calls the model once per attempt, so an
 * error on its way out of there is a failed attempt: say so when another one follows.
 */
function noticeRetries(model: ResolvedModel["model"]) {
  let attempt = 1;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        try {
          const result = await doGenerate();
          attempt = 1;
          return result;
        } catch (e) {
          const again = APICallError.isInstance(e) && e.isRetryable && attempt <= MAX_RETRIES;
          if (again) log.warn(`The model request failed (${e.message}), attempt ${attempt} of ${MAX_RETRIES + 1}; trying again.`);
          attempt = again ? attempt + 1 : 1;
          throw e;
        }
      },
    },
  });
}

async function runOnce(run: StageRun): Promise<StageResult> {
  const resolved = resolveModel(modelFor(run.config));
  const { root } = run.config;

  let history: ModelMessage[] = [];
  if (run.resume) {
    const saved = loadSession(root, run.resume);
    if (!saved) throw new Error(`no saved session ${run.resume}`);
    if (saved.model !== resolved.id) throw new Error(`it ran on ${saved.model}, this run uses ${resolved.id}`);
    history = saved.messages;
  }

  const price = priceFor(resolved.id, run.config.pricing);
  if (!price && !warnedNoPrice.has(resolved.id)) {
    warnedNoPrice.add(resolved.id);
    log.warn(
      `Keel has no price for ${resolved.id}, so costs show as $0 and budgets.maxCostUsd can't stop a run. ` +
        `Add it under "pricing" in keel.config.json (USD per million tokens).`,
    );
  }

  const mcp = await connectMcp(mcpServersFor(run.config, run.stage, { noMcp: run.noMcp }), run.cwd);
  const tools = logged({ ...mcp.tools, ...localTools(run.cwd, run.access, run.protectedPaths, run.shell ?? run.config.build) });
  const maxTurns = run.maxTurns ?? run.config.budgets.maxTurnsPerStage;
  const opening = history.length === 0 ? (run.opening ?? []) : [];
  const messages: ModelMessage[] = [...history, { role: "user", content: opening.length ? [...opening, { type: "text", text: run.prompt }] : run.prompt }];

  const said: ModelMessage[] = [];
  let usage: Usage = ZERO;
  let turns = 0;
  let text = "";
  let stopped: StageResult["stopped"];
  let error: string | undefined;
  const overBudget = () => run.maxCostUsd !== undefined && usage.costUsd >= run.maxCostUsd;

  const agent = new ToolLoopAgent({
    model: noticeRetries(resolved.model),
    instructions: run.system,
    tools,
    stopWhen: [isStepCount(maxTurns), overBudget],
    maxRetries: MAX_RETRIES,
    maxOutputTokens: maxOutputTokens(resolved.provider),
    providerOptions: cacheOptions(resolved.provider),
  });

  try {
    const result = await agent.generate({
      messages,
      onStepEnd: (step) => {
        turns++;
        usage = add(usage, fromTokens(step.usage, price));
        said.push(...step.response.messages);
      },
    });
    text = result.text;
    if (result.finishReason === "tool-calls") {
      stopped = overBudget() ? "budget" : "turns";
      error = stopped === "budget" ? "the cost budget ran out" : `it used all ${maxTurns} turns`;
    } else if (result.finishReason === "length") {
      [stopped, error] = ["error", "the answer was cut off at the model's output limit"];
    } else if (!["stop", "other"].includes(result.finishReason)) {
      [stopped, error] = ["error", `the model ended with "${result.finishReason}"`];
    }
  } catch (e) {
    [stopped, error] = ["error", e instanceof Error ? e.message : String(e)];
  } finally {
    await mcp.close();
  }

  // A fork gets its own id so the session it came from stays as it was, for a rerun of that stage.
  const sessionId = turns > 0 ? (run.resume && !run.fork ? run.resume : randomUUID()) : undefined;
  if (sessionId) saveSession(root, { id: sessionId, model: resolved.id, messages: [...messages, ...said] });
  return { ok: !stopped && text.length > 0, text, usage, sessionId, resumed: Boolean(run.resume), turns, model: resolved.id, stopped, error };
}
