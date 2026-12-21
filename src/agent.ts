import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isStepCount, ToolLoopAgent, type ModelMessage, type ToolSet } from "ai";
import { mcpServersFor, modelFor, type KeelConfig, type StageName } from "./config.js";
import { c, log } from "./log.js";
import { connectMcp } from "./mcp.js";
import { cacheOptions, priceFor, resolveModel } from "./models.js";
import { localTools, type Access } from "./tools.js";
import { add, fromTokens, ZERO, type Usage } from "./usage.js";

/**
 * One Keel stage = one tool loop on Vercel's AI SDK (ToolLoopAgent), on whichever model the run uses.
 * Keel decides which tools a stage gets; the model never decides that itself.
 *
 *   read   — planning stages and the reviewer: look, never touch
 *   build  — the builder: may edit files and run commands inside its worktree only
 */
export type { Access } from "./tools.js";
export { checkToolUse } from "./tools.js";

export interface StageRun {
  stage: StageName;
  config: KeelConfig;
  system: string;
  prompt: string;
  cwd: string;
  access: Access;
  maxTurns?: number;
  noMcp?: boolean;
  /** Absolute paths no tool may edit, whatever the stage (e.g. the PRD). */
  protectedPaths?: string[];
  /**
   * Session reuse: continue (or fork) an earlier session, so the conversation it had (the files it
   * already read) is sent again as a cacheable prefix instead of being read again.
   */
  resume?: string;
  fork?: boolean;
  /** Totals Keel already counted for the session being resumed: the start of its running totals. */
  baseline?: Usage;
  /** The prompt to use if the session can't be resumed and Keel starts a fresh one instead. */
  freshPrompt?: string;
}

export interface StageResult {
  ok: boolean;
  text: string;
  /** What this run added: cost and tokens. Equal to usage.costUsd. */
  costUsd: number;
  usage: Usage;
  /** The session's running totals after this run (the baseline for the next resume). */
  totals: Usage;
  sessionId?: string;
  /** True when an earlier session was continued or forked. */
  resumed: boolean;
  turns: number;
  /** The model the stage ran on, "<provider>:<model>". */
  model: string;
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
  return runOnce({ ...run, resume: undefined, fork: undefined, baseline: undefined, prompt: run.freshPrompt ?? run.prompt });
}

const warnedNoPrice = new Set<string>();

async function runOnce(run: StageRun): Promise<StageResult> {
  const resolved = resolveModel(modelFor(run.config));
  const root = run.config.root;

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
  const tools = logged({ ...mcp.tools, ...localTools(run.cwd, run.access, run.protectedPaths, run.config.build) });
  const maxTurns = run.maxTurns ?? run.config.budgets.maxTurnsPerStage;
  const messages: ModelMessage[] = [...history, { role: "user", content: run.prompt }];

  let usage: Usage = ZERO;
  let turns = 0;
  let text = "";
  let error: string | undefined;
  let sessionId: string | undefined;

  const agent = new ToolLoopAgent({
    model: resolved.model,
    instructions: run.system,
    tools,
    stopWhen: isStepCount(maxTurns),
    providerOptions: cacheOptions(resolved.provider),
  });

  try {
    const result = await agent.generate({
      messages,
      onStepEnd: (step) => {
        turns++;
        usage = add(usage, fromTokens(step.usage, price));
      },
    });
    text = result.text;
    if (result.finishReason === "tool-calls") error = "error_max_turns";
    else if (result.finishReason === "length") error = "error_max_tokens";
    else if (!["stop", "other"].includes(result.finishReason)) error = `finish_${result.finishReason}`;
    // A fork gets its own id so the session it came from stays as it was, for a rerun of that stage.
    sessionId = run.resume && !run.fork ? run.resume : randomUUID();
    saveSession(root, { id: sessionId, model: resolved.id, messages: [...messages, ...result.responseMessages] });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    log.warn(c.dim(`${resolved.id}: ${error}`));
  } finally {
    await mcp.close();
  }

  const totals = add(run.resume ? (run.baseline ?? ZERO) : ZERO, usage);
  return { ok: !error && text.length > 0, text, costUsd: usage.costUsd, usage, totals, sessionId, resumed: Boolean(run.resume), turns, model: resolved.id, error };
}

/** Pull the last ```json fenced block out of an agent's answer. */
export function extractJson<T = unknown>(text: string): T {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  const raw = blocks.length ? blocks[blocks.length - 1][1] : text;
  try {
    return JSON.parse(raw.trim()) as T;
  } catch {
    throw new Error("The agent's answer did not contain valid JSON where Keel expected it.");
  }
}

/** Everything before the last ```json block: the human-readable part. */
export function stripJson(text: string): string {
  const idx = text.lastIndexOf("```json");
  return (idx >= 0 ? text.slice(0, idx) : text).trim();
}
