import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_MODEL, parseModel } from "./models.js";

/**
 * keel.config.json — the only place that knows about your MCPs, repo and budgets.
 * Stage prompts never name a specific MCP; they describe what they need and the
 * agent picks from whatever tools the configured servers expose.
 */

const McpServer = z
  .object({
    // stdio server
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    // remote server
    type: z.enum(["stdio", "http", "sse"]).optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    // Keel-only hints, stripped before Keel connects to the server
    keel: z
      .object({
        useFor: z.array(z.string()).default([]),
        stages: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .refine((s) => Boolean(s.command || s.url), "an MCP server needs a command or a url");

export const STAGES = ["understand", "map", "size", "design", "build", "review"] as const;
export type StageName = (typeof STAGES)[number];

const Price = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative().optional(),
});

const Config = z.object({
  // "<provider>:<model>", e.g. "anthropic:claude-sonnet-5-5", "openai:gpt-6.2-sol", "google:gemini-3.5-flash".
  // --model and KEEL_MODEL override it for one run.
  model: z.string().optional(),
  // USD per million tokens, per model, for models Keel has no price for (or to correct one).
  pricing: z.record(z.string(), Price).default({}),
  repo: z.object({
    path: z.string().default("."),
    baseBranch: z.string().default("main"),
    testCommand: z.string().optional(),
    lintCommand: z.string().optional(),
  }),
  mcpServers: z.record(z.string(), McpServer).default({}),
  conventions: z.string().default("conventions.md"),
  cache: z
    .object({
      // Continue the previous stage's session (Map → Size → Design, builder rounds), so files
      // already read are served from the prompt cache instead of read again.
      reuseSessions: z.boolean().default(true),
    })
    .prefault({}),
  // How the builder's shell commands and the lint/test checks run. See "Security model" in the README.
  build: z
    .object({
      // "auto": sandbox-exec on macOS, bubblewrap on Linux when installed; plain otherwise, with a warning.
      sandbox: z.enum(["auto", "required", "off"]).default("auto"),
      network: z.boolean().default(true),
      // Secret-looking environment variables to pass through anyway (e.g. a private registry token).
      passEnv: z.array(z.string()).default([]),
    })
    .prefault({}),
  budgets: z
    .object({
      maxTurnsPerStage: z.number().int().positive().default(40),
      maxBuildTurns: z.number().int().positive().default(120),
      maxReviewRounds: z.number().int().positive().default(3),
      maxCostUsd: z.number().positive().default(15),
    })
    .prefault({}),
});

export type McpServerConfig = z.infer<typeof McpServer>;
export type KeelConfig = z.infer<typeof Config> & { root: string };

export const CONFIG_FILE = "keel.config.json";

/** The model a run uses: --model, then KEEL_MODEL, then keel.config.json, then Keel's default. */
export function modelFor(config: KeelConfig): string {
  return config.model ?? DEFAULT_MODEL;
}

export function loadConfig(root = process.cwd(), overrides: { model?: string } = {}): KeelConfig {
  const file = resolve(root, CONFIG_FILE);
  if (!existsSync(file)) {
    throw new Error(`No ${CONFIG_FILE} in ${root}. Run \`keel init\` first.`);
  }
  const parsed = Config.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`Invalid ${CONFIG_FILE}:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  }
  const model = overrides.model ?? process.env.KEEL_MODEL ?? parsed.data.model;
  if (model) parseModel(model); // fail now, with a clear message, not in the middle of a stage
  return { ...parsed.data, model, root, repo: { ...parsed.data.repo, path: resolve(root, parsed.data.repo.path) } };
}

/** MCP servers this stage may see, without Keel's own hint fields. */
export function mcpServersFor(config: KeelConfig, stage: StageName, opts: { noMcp?: boolean } = {}) {
  if (opts.noMcp) return {};
  const out: Record<string, Omit<McpServerConfig, "keel">> = {};
  for (const [name, server] of Object.entries(config.mcpServers)) {
    const allowed = server.keel?.stages;
    if (allowed && !allowed.includes(stage)) continue;
    const { keel: _hints, ...rest } = server;
    out[name] = rest;
  }
  return out;
}

/** Human-readable hints ("prefer `code` for code-search") added to stage prompts. */
export function mcpHints(config: KeelConfig, stage: StageName, opts: { noMcp?: boolean } = {}): string {
  const names = Object.keys(mcpServersFor(config, stage, opts));
  if (names.length === 0) {
    return "No MCP servers are connected. Use the built-in Read, Grep and Glob tools on the local checkout.";
  }
  const lines = names.map((n) => {
    const use = config.mcpServers[n]?.keel?.useFor ?? [];
    return use.length ? `- \`${n}\`: prefer it for ${use.join(", ")}` : `- \`${n}\``;
  });
  return `Connected MCP servers (pick tools by their descriptions):\n${lines.join("\n")}\nFall back to Read, Grep and Glob on the local checkout when an MCP can't answer.`;
}
