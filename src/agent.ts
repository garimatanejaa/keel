import { query, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { isAbsolute, relative, resolve } from "node:path";
import { mcpServersFor, type KeelConfig, type StageName } from "./config.js";
import { c, log } from "./log.js";

/**
 * One Keel stage = one Agent SDK query().
 * Keel decides which tools a stage gets; the model never decides that itself.
 *
 *   read   — planning stages and the reviewer: look, never touch
 *   build  — the builder: may edit files and run commands inside its worktree only
 */
export type Access = "read" | "build";

const READ_TOOLS = ["Read", "Grep", "Glob"];
const BUILD_TOOLS = [...READ_TOOLS, "Edit", "Write", "Bash"];
const ALWAYS_OFF = ["WebFetch", "WebSearch", "Task", "NotebookEdit"];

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
}

export interface StageResult {
  ok: boolean;
  text: string;
  costUsd: number;
  turns: number;
  error?: string;
}

/** Commands an agent must never run. Keel itself pushes and opens PRs, after you say so. */
const FORBIDDEN_COMMANDS: Array<[RegExp, string]> = [
  [/\bgit\s+push\b/, "Agents never push. Keel pushes the branch when you run `keel pr`."],
  [/\bgit\s+(merge|rebase|cherry-pick)\b/, "Agents don't rewrite or merge history."],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--?\s|branch\s+-D|remote|worktree)\b/, "Destructive git commands are blocked."],
  [/\bgit\s+commit\b/, "Keel commits once the reviewer passes. Leave changes uncommitted."],
  [/\bgh\s+(pr|release|repo)\b/, "Only Keel talks to GitHub."],
  [/\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|\.\.)/, "Recursive deletes outside the worktree are blocked."],
  [/\b(sudo|ssh|scp)\b/, "Not allowed inside a Keel build."],
];

export function guard(cwd: string, access: Access, protectedPaths: string[] = []): HookCallback {
  const locked = new Set(protectedPaths.map((p) => resolve(p)));
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const deny = (reason: string) => {
      log.tool(c.amber(`blocked: ${reason}`));
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: reason,
        },
      };
    };
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

    if (access === "read" && ["Edit", "Write", "Bash", "MultiEdit"].includes(input.tool_name)) {
      return deny("This stage is read-only.");
    }
    if (input.tool_name === "Bash") {
      const cmd = String(toolInput.command ?? "");
      for (const [pattern, reason] of FORBIDDEN_COMMANDS) if (pattern.test(cmd)) return deny(reason);
    }
    if (["Edit", "Write", "MultiEdit"].includes(input.tool_name)) {
      const target = String(toolInput.file_path ?? "");
      const abs = isAbsolute(target) ? target : resolve(cwd, target);
      const rel = relative(cwd, abs);
      if (rel.startsWith("..") || isAbsolute(rel)) return deny(`Edits must stay inside the worktree (${cwd}).`);
      if (locked.has(abs)) return deny("The PRD is input to Keel, never something to change.");
    }
    return {};
  };
}

function describeToolUse(name: string, input: Record<string, unknown>): string {
  const pick = input.file_path ?? input.pattern ?? input.command ?? input.path ?? "";
  const short = String(pick).replace(/\s+/g, " ").slice(0, 100);
  return short ? `${name} ${short}` : name;
}

export async function runStage(run: StageRun): Promise<StageResult> {
  const mcpServers = mcpServersFor(run.config, run.stage, { noMcp: run.noMcp });
  const mcpWildcards = Object.keys(mcpServers).map((n) => `mcp__${n}__*`);
  const tools = run.access === "build" ? BUILD_TOOLS : READ_TOOLS;
  const disallowed = run.access === "build" ? ALWAYS_OFF : [...ALWAYS_OFF, "Edit", "Write", "Bash", "MultiEdit"];
  const maxTurns = run.maxTurns ?? run.config.budgets.maxTurnsPerStage;

  let text = "";
  let costUsd = 0;
  let turns = 0;
  let error: string | undefined;

  const stream = query({
    prompt: run.prompt,
    options: {
      cwd: run.cwd,
      model: run.config.model,
      systemPrompt: run.system,
      allowedTools: [...tools, ...mcpWildcards],
      disallowedTools: disallowed,
      // Typed loosely: Keel's config mirrors the SDK's server shapes after stripping its own hints.
      mcpServers: mcpServers as never,
      maxTurns,
      tools,
      permissionMode: run.access === "build" ? "acceptEdits" : "default",
      hooks: { PreToolUse: [{ hooks: [guard(run.cwd, run.access, run.protectedPaths)] }] },
    },
  });

  for await (const message of stream) {
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "tool_use") log.tool(describeToolUse(block.name, block.input as Record<string, unknown>));
      }
    } else if (message.type === "result") {
      costUsd = message.total_cost_usd ?? 0;
      turns = message.num_turns ?? 0;
      if (message.subtype === "success") text = message.result;
      else error = message.subtype;
    }
  }

  return { ok: !error && text.length > 0, text, costUsd, turns, error };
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
