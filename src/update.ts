import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { c, log } from "./log.js";

/**
 * Tells you when a newer @garimatanejaa/keel is on npm. Checks at most once a day, never blocks for
 * more than ~1.5s, and stays quiet when there's no terminal, in CI, or with KEEL_NO_UPDATE_CHECK=1.
 */
export const PACKAGE = "@garimatanejaa/keel";
const CACHE = join(homedir(), ".keel-update-check.json");
const DAY = 24 * 60 * 60 * 1000;

export function newer(latest: string, current: string): boolean {
  const parse = (v: string) => v.split("-")[0].split(".").map((n) => Number(n) || 0);
  const [a, b] = [parse(latest), parse(current)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

export async function latestVersion(timeoutMs = 1500): Promise<string | null> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${PACKAGE.replace("/", "%2F")}/latest`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return ((await res.json()) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

export async function notifyIfOutdated(current: string) {
  if (!process.stdout.isTTY || process.env.CI || process.env.KEEL_NO_UPDATE_CHECK) return;
  let cache: { checkedAt?: number; latest?: string } = {};
  try {
    if (existsSync(CACHE)) cache = JSON.parse(readFileSync(CACHE, "utf8"));
  } catch {
    cache = {};
  }
  if (!cache.checkedAt || Date.now() - cache.checkedAt > DAY) {
    const latest = await latestVersion();
    if (latest) {
      cache = { checkedAt: Date.now(), latest };
      try {
        writeFileSync(CACHE, JSON.stringify(cache));
      } catch {
        /* read-only home: check again next time */
      }
    }
  }
  if (cache.latest && newer(cache.latest, current)) {
    log.line(c.amber(`\nkeel ${cache.latest} is out (you have ${current}). Update: ${c.bold("keel update")} or npm i -g ${PACKAGE}@latest`));
  }
}
