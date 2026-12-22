import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { KeelConfig } from "./config.js";
import { c, log } from "./log.js";

/**
 * The test and lint commands come from a repo's keel.config.json and run through your shell, on code
 * an agent has just written. A person has to say yes first, once per repo and set of commands.
 * Approvals live in your home folder so that a repo can't approve itself.
 */
export interface Terminal {
  interactive: boolean;
  ask: (question: string) => Promise<string>;
}

const terminal = (): Terminal => ({
  interactive: Boolean(process.stdin.isTTY),
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
});

const store = () => join(homedir(), ".keel-allowed-checks.json");

const commandsOf = (config: KeelConfig) =>
  [config.repo.lintCommand, config.repo.testCommand].filter((x): x is string => Boolean(x));

const keyOf = (config: KeelConfig) =>
  createHash("sha256")
    .update(JSON.stringify([resolve(config.root), resolve(config.repo.path), config.repo.lintCommand ?? null, config.repo.testCommand ?? null]))
    .digest("hex");

function approved(): string[] {
  try {
    const list: unknown = existsSync(store()) ? JSON.parse(readFileSync(store(), "utf8")) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return []; // unreadable: ask again
  }
}

/** Show the commands and ask. Throws unless the answer is yes. */
export async function approveChecks(config: KeelConfig, term: Terminal = terminal()) {
  if (!term.interactive) throw new Error("Approving commands needs a terminal. Run `keel allow-checks` yourself.");
  const commands = commandsOf(config);
  if (commands.length === 0) return log.ok("No test or lint command configured.");
  log.gate("Keel will run these in your shell, on code the builder agent has written:");
  const reply = await term.ask(`${commands.map((x) => `    ${x}`).join("\n")}\n  Allow for this repo? [y/N] ${c.teal("›")} `);
  if (!/^y(es)?$/i.test(reply.trim())) throw new Error("Commands not approved, so nothing was run.");
  writeFileSync(store(), JSON.stringify([...new Set([...approved(), keyOf(config)])], null, 2), { mode: 0o600 });
  log.ok("Approved. Keel asks again if the commands change.");
}

export async function ensureChecksApproved(config: KeelConfig, term: Terminal = terminal()) {
  if (commandsOf(config).length === 0 || process.env.KEEL_ALLOW_CHECKS === "1") return;
  if (approved().includes(keyOf(config))) return;
  if (!term.interactive) {
    throw new Error(
      `Not approved to run: ${commandsOf(config).join(" · ")}\n` +
        "Run `keel allow-checks` in your terminal, then build again. In CI, set KEEL_ALLOW_CHECKS=1.",
    );
  }
  await approveChecks(config, term);
}
