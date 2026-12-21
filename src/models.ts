import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

/**
 * Which model a stage runs on. Keel talks to every provider through Vercel's AI SDK, so a model is
 * just "<provider>:<model id>", e.g. "anthropic:claude-sonnet-5-5", "openai:gpt-6.2-sol" or
 * "google:gemini-3.5-flash". API keys come from each provider's usual environment variable.
 */

export const PROVIDERS = {
  anthropic: { env: ["ANTHROPIC_API_KEY"], example: "anthropic:claude-sonnet-5-5" },
  openai: { env: ["OPENAI_API_KEY"], example: "openai:gpt-6.2-sol" },
  google: { env: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"], example: "google:gemini-3.5-flash" },
} as const;
export type ProviderName = keyof typeof PROVIDERS;

export const DEFAULT_MODEL = "anthropic:claude-sonnet-5-5";

/** Short names the Claude Agent SDK accepted, so older keel.config.json files keep working. */
const ALIASES: Record<string, string> = {
  sonnet: "anthropic:claude-sonnet-5-5",
  opus: "anthropic:claude-opus-5-5",
  haiku: "anthropic:claude-haiku-5-5",
};

/** USD per million tokens. cacheWrite is what writing to the prompt cache costs, where a provider charges for it. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number;
}

/**
 * Standard-tier list prices for the models most people will pick, as the providers published them
 * in December 2026 (Anthropic 5-minute cache writes; OpenAI and Google short-context rates).
 * Prices change: set "pricing" in keel.config.json to override one or add another model.
 */
export const BUILTIN_PRICES: Record<string, Price> = {
  "anthropic:claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "anthropic:claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "anthropic:claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "anthropic:claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "anthropic:claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  // Prompts up to 100k tokens. Longer prompts cost 5x on Haiku 5.5.
  "anthropic:claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "openai:gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4 },
  "openai:gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1 },
  "openai:gpt-6.1-terra": { input: 1, output: 5, cacheRead: 0.05 },
  "openai:gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  // Prompts up to 200k tokens. Longer prompts cost more on 3.1 Pro.
  "google:gemini-3.1-pro-preview": { input: 2, output: 12, cacheRead: 0.2 },
  "google:gemini-3.5-flash": { input: 1.5, output: 9, cacheRead: 0.15 },
  "google:gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cacheRead: 0.025 },
};

/** A model Keel made itself, never a bare id for the AI SDK to look up. */
type Model = Exclude<LanguageModel, string>;

export interface ResolvedModel {
  /** Normalised "<provider>:<model id>". */
  id: string;
  provider: string;
  modelId: string;
  model: Model;
}

/** Turn "anthropic:x", "anthropic/x", a bare "claude-…"/"gpt-…"/"gemini-…" or an alias into provider + id. */
export function parseModel(spec: string): { provider: string; modelId: string; id: string } {
  const raw = ALIASES[spec.trim()] ?? spec.trim();
  const m = raw.match(/^([a-z0-9-]+)[:/](.+)$/i);
  let provider: string;
  let modelId: string;
  if (m) {
    provider = m[1].toLowerCase();
    modelId = m[2];
  } else if (/^claude-/.test(raw)) {
    [provider, modelId] = ["anthropic", raw];
  } else if (/^(gpt-|o\d)/.test(raw)) {
    [provider, modelId] = ["openai", raw];
  } else if (/^gemini-/.test(raw)) {
    [provider, modelId] = ["google", raw];
  } else {
    throw new Error(`Can't tell which provider "${spec}" belongs to. Write it as <provider>:<model>, e.g. ${DEFAULT_MODEL}.`);
  }
  return { provider, modelId, id: `${provider}:${modelId}` };
}

/** Tests swap in a fake model here; nothing else does. */
let testModel: ((id: string) => Model) | null = null;
export function setModelForTests(fake: ((id: string) => Model) | null) {
  testModel = fake;
}

function apiKey(provider: ProviderName): string {
  const names = PROVIDERS[provider].env;
  for (const name of names) if (process.env[name]) return process.env[name] as string;
  throw new Error(`No API key for ${provider}. Set ${names.join(" or ")} (or pick another provider with --model).`);
}

/**
 * ANTHROPIC_BASE_URL is the gateway's root for Claude Code and Anthropic's own SDKs
 * (https://gateway.example.com), but the AI SDK wants the version in it. Accept both.
 */
export function anthropicBaseUrl(url = process.env.ANTHROPIC_BASE_URL): string | undefined {
  const base = url?.trim().replace(/\/+$/, "");
  if (!base) return undefined;
  return /\/v\d+$/.test(base) ? base : `${base}/v1`;
}

export function resolveModel(spec: string): ResolvedModel {
  const { provider, modelId, id } = parseModel(spec);
  if (testModel) return { id, provider, modelId, model: testModel(id) };
  switch (provider) {
    case "anthropic":
      return { id, provider, modelId, model: createAnthropic({ apiKey: apiKey("anthropic"), baseURL: anthropicBaseUrl() })(modelId) };
    case "openai":
      return { id, provider, modelId, model: createOpenAI({ apiKey: apiKey("openai") })(modelId) };
    case "google":
      return {
        id,
        provider,
        modelId,
        model: createGoogleGenerativeAI({ apiKey: apiKey("google"), baseURL: process.env.GOOGLE_GENERATIVE_AI_BASE_URL })(modelId),
      };
    default:
      throw new Error(`Keel doesn't support the provider "${provider}" yet. Use one of: ${Object.keys(PROVIDERS).join(", ")}.`);
  }
}

/** The price Keel uses for a model: keel.config.json's "pricing" first, then the built-in list. */
export function priceFor(id: string, overrides: Record<string, Price> = {}): Price | undefined {
  return overrides[id] ?? BUILTIN_PRICES[id];
}

/**
 * The most one answer may be. The AI SDK knows the limit of the Claude models it was released with and
 * lowers this to fit; a newer one it would hold to 4,096 tokens, which cuts off any long file or design.
 */
export function maxOutputTokens(provider: string) {
  return provider === "anthropic" ? 64_000 : undefined;
}

/**
 * Provider options that keep the prompt cache working across a stage's tool loop.
 * Anthropic needs it asked for: a top-level cache_control caches the whole conversation so far on
 * every request. OpenAI and Gemini cache long prompts on their own.
 */
export function cacheOptions(provider: string) {
  return provider === "anthropic" ? { anthropic: { cacheControl: { type: "ephemeral" as const } } } : undefined;
}
