/**
 * Token and cost accounting for one stage or a whole feature.
 *
 * Keel adds up what every model call in a stage used, prices it per model (see models.ts and
 * "pricing" in keel.config.json), and keeps each session's running totals so a resumed or forked
 * session is never charged twice.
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

/** Token counts as the AI SDK reports them for one model call or a whole run. */
export interface TokenCounts {
  inputTokens?: number;
  inputTokenDetails?: { noCacheTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
  outputTokens?: number;
}

/** USD per million tokens. */
export interface PriceLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number;
}

/**
 * Keel's usage from the AI SDK's token counts, priced with `price` (USD per million tokens).
 * Without a price the tokens are still counted and the cost is 0.
 */
export function fromTokens(u: TokenCounts, price?: PriceLike): Usage {
  const d = u.inputTokenDetails ?? {};
  const cacheRead = d.cacheReadTokens ?? 0;
  const cacheWrite = d.cacheWriteTokens ?? 0;
  const input = d.noCacheTokens ?? Math.max(0, (u.inputTokens ?? 0) - cacheRead - cacheWrite);
  const output = u.outputTokens ?? 0;
  const costUsd = price
    ? (input * price.input + output * price.output + cacheRead * price.cacheRead + cacheWrite * (price.cacheWrite ?? price.input)) / 1e6
    : 0;
  return add(ZERO, { costUsd, input, output, cacheRead, cacheWrite });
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
