import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_MODEL, parseModel } from "./models.js";

/**
 * keel.config.json — the only place that knows about your MCPs, repo and budgets.
 * Stage prompts never name a specific MCP; they describe what they need and the
 * agent picks from whatever tools the configured servers expose.
 *
 * Objects are strict: a misspelt budget that's quietly ignored is worse than an error.
 */

export const STAGES = ["understand", "map", "size", "design", "build", "review"] as const;
export type StageName = (typeof STAGES)[number];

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
    // Keel-only settings, stripped before Keel connects to the server
    keel: z
      .strictObject({
        useFor: z.array(z.string()).default([]),
        stages: z.array(z.enum(STAGES)).optional(),
        // Only these tools of the server, by name or glob ("get_*"). Default: all of them.
        tools: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .refine((s) => Boolean(s.command || s.url), "an MCP server needs a command or a url");

const Price = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative().optional(),
});

const Config = z.strictObject({
  $schema: z.string().optional(),
  $comment: z.string().optional(),
  // "<provider>:<model>", e.g. "anthropic:claude-sonnet-5-5", "openai:gpt-6.2-sol", "google:gemini-3.5-flash".
  // --model and KEEL_MODEL override it for one run.
  model: z.string().optional(),
  // USD per million tokens, per model, for models Keel has no price for (or to correct one).
  pricing: z.record(z.string(), Price).default({}),
  repo: z
    .strictObject({
      path: z.string().default("."),
      baseBranch: z.string().default("main"),
      // Run once in a new worktree, which starts without node_modules and the like, e.g. "npm ci".
      setupCommand: z.string().optional(),
      testCommand: z.string().optional(),
      lintCommand: z.string().optional(),
    })
    .prefault({}),
  mcpServers: z.record(z.string(), McpServer).default({}),
  conventions: z.string().default("conventions.md"),
  cache: z
    .strictObject({
      // Continue the previous stage's session (Map → Size → Design, builder rounds), so files
      // already read are served from the prompt cache instead of read again.
      reuseSessions: z.boolean().default(true),
    })
    .prefault({}),
  // How the builder's shell commands and the setup/lint/test commands run. See "Security model" in the README.
  build: z
    .strictObject({
      // "auto": sandbox-exec on macOS, bubblewrap on Linux when it works; plain otherwise, with a warning.
      sandbox: z.enum(["auto", "required", "off"]).default("auto"),
      network: z.boolean().default(true),
      // Secret-looking environment variables to pass through anyway (e.g. a private registry token).
      passEnv: z.array(z.string()).default([]),
      // Credential files or sockets commands may use after all (e.g. "~/.npmrc").
      passFiles: z.array(z.string()).default([]),
    })
    .prefault({}),
  budgets: z
    .strictObject({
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
  let json: unknown;
  try {
    json = JSON.parse(withoutComments(readFileSync(file, "utf8")));
  } catch (e) {
    throw new Error(`${CONFIG_FILE} isn't valid JSON: ${(e as Error).message}`);
  }
  const parsed = Config.safeParse(json);
  if (!parsed.success) {
    throw new Error(`Invalid ${CONFIG_FILE}:\n${parsed.error.issues.map((i) => `  ${i.path.join(".") || "(top level)"}: ${i.message}`).join("\n")}`);
  }
  const model = overrides.model ?? process.env.KEEL_MODEL ?? parsed.data.model;
  if (model) parseModel(model); // fail now, with a clear message, not in the middle of a stage
  return { ...parsed.data, model, root, repo: { ...parsed.data.repo, path: resolve(root, parsed.data.repo.path) } };
}

/** JSON with // and /* *\/ comments and trailing commas, as in the README, made plain. Strings are left alone. */
export function withoutComments(text: string): string {
  const string = String.raw`"(?:\\.|[^"\\])*"`;
  return text
    .replace(new RegExp(String.raw`${string}|\/\/[^\n]*|\/\*[\s\S]*?\*\/`, "g"), (m) => (m.startsWith('"') ? m : ""))
    .replace(new RegExp(String.raw`${string}|,(?=\s*[}\]])`, "g"), (m) => (m.startsWith('"') ? m : ""));
}

/** ${VAR} and ${VAR:-default} filled in from the environment, as in Claude Code's .mcp.json, so secrets stay out of the file. */
export function expandEnv<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
      const found = env[name] || fallback;
      if (found === undefined) throw new Error(`environment variable ${name} isn't set`);
      return found;
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => expandEnv(v, env)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v, env)])) as T;
  return value;
}

/** MCP servers this stage may see. */
export function mcpServersFor(config: KeelConfig, stage: StageName, opts: { noMcp?: boolean } = {}): Record<string, McpServerConfig> {
  if (opts.noMcp) return {};
  return Object.fromEntries(Object.entries(config.mcpServers).filter(([, server]) => server.keel?.stages?.includes(stage) ?? true));
}

/** Human-readable hints ("prefer `code` for code-search") added to stage prompts. */
export function mcpHints(config: KeelConfig, stage: StageName, opts: { noMcp?: boolean } = {}): string {
  const servers = Object.entries(mcpServersFor(config, stage, opts));
  if (servers.length === 0) {
    return "No MCP servers are connected. Use the built-in Read, Grep and Glob tools on the local checkout.";
  }
  const lines = servers.map(([name, server]) => {
    const use = server.keel?.useFor ?? [];
    return use.length ? `- \`${name}\`: prefer it for ${use.join(", ")}` : `- \`${name}\``;
  });
  return `Connected MCP servers (pick tools by their descriptions):\n${lines.join("\n")}\nFall back to Read, Grep and Glob on the local checkout when an MCP can't answer.`;
}
