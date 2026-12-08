/**
 * Token and cost accounting for one stage or a whole feature.
 *
 * The SDK reports cumulative totals per session, and a resumed or forked session starts from
 * the totals of the session it came from. Keel remembers each session's totals so it can
 * charge only what a stage actually added, never the same tokens twice.
 */
export interface Usage {
  costUsd: number;
  /** Uncached input tokens. */
  input: number;
  output: number;
  /** Input tokens read from the prompt cache (cheap). */
  cacheRead: number;
  /** Input tokens written to the prompt cache (a little dearer than plain input, once). */
  cacheWrite: number;
}

export const ZERO: Usage = { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const KEYS = Object.keys(ZERO) as Array<keyof Usage>;
const round = (k: keyof Usage, v: number) => (k === "costUsd" ? Number(v.toFixed(6)) : Math.round(v));

export function add(a: Usage, b: Usage): Usage {
  return Object.fromEntries(KEYS.map((k) => [k, round(k, (a[k] ?? 0) + (b[k] ?? 0))])) as unknown as Usage;
}

export function sub(a: Usage, b: Usage): Usage {
  return Object.fromEntries(KEYS.map((k) => [k, round(k, Math.max(0, (a[k] ?? 0) - (b[k] ?? 0)))])) as unknown as Usage;
}

interface ModelUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
}
interface ResultLike {
  total_cost_usd?: number;
  modelUsage?: Record<string, ModelUsageLike>;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

/** Totals from an SDK result message. modelUsage covers every model call; usage is the main loop only. */
export function fromResult(message: ResultLike): Usage {
  const models = Object.values(message.modelUsage ?? {});
  if (models.length) {
    const sum = (f: (m: ModelUsageLike) => number | undefined) => models.reduce((n, m) => n + (f(m) ?? 0), 0);
    return {
      costUsd: message.total_cost_usd ?? sum((m) => m.costUSD),
      input: sum((m) => m.inputTokens),
      output: sum((m) => m.outputTokens),
      cacheRead: sum((m) => m.cacheReadInputTokens),
      cacheWrite: sum((m) => m.cacheCreationInputTokens),
    };
  }
  const u = message.usage ?? {};
  return {
    costUsd: message.total_cost_usd ?? 0,
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
}

/**
 * What a run added on top of the session it resumed. If the totals came back lower than what
 * Keel already counted for that session (the SDK found no saved totals), they are all new spend.
 */
export function delta(totals: Usage, baseline: Usage | undefined): Usage {
  if (!baseline || totals.costUsd + 1e-9 < baseline.costUsd) return totals;
  return sub(totals, baseline);
}

/** Share of input tokens served from the cache. */
export function cacheHitRate(u: Usage): number {
  const all = u.input + u.cacheRead + u.cacheWrite;
  return all ? u.cacheRead / all : 0;
}

export const pct = (n: number) => `${Math.round(n * 100)}%`;

export function describe(u: Usage): string {
  return `$${u.costUsd.toFixed(2)} · ${pct(cacheHitRate(u))} of input from cache`;
}
