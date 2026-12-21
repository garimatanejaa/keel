import { appendFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  dim: paint(2),
  bold: paint(1),
  teal: paint(36),
  amber: paint(33),
  red: paint(31),
  green: paint(32),
};

/**
 * Every line Keel prints for a feature is also appended to .keel/<feature>/run.log,
 * so a long build started in the background (e.g. from the Claude Code plugin) can be followed.
 */
let logFile: string | null = null;
export function setLogFile(path: string | null) {
  logFile = path;
}

function out(line: string, stream: "out" | "err" = "out") {
  (stream === "err" ? console.error : console.log)(line);
  if (logFile) {
    try {
      appendFileSync(logFile, `${new Date().toISOString().slice(11, 19)} ${stripVTControlCharacters(line).trimStart()}\n`);
    } catch {
      logFile = null; // the feature folder went away; keep printing to the terminal
    }
  }
}

export const log = {
  stage: (name: string, detail = "") => out(`\n${c.teal("▸")} ${c.bold(name)}${detail ? c.dim(`  ${detail}`) : ""}`),
  step: (msg: string) => out(`  ${c.dim("·")} ${msg}`),
  tool: (msg: string) => out(`    ${c.dim(msg)}`),
  ok: (msg: string) => out(`${c.green("✓")} ${msg}`),
  warn: (msg: string) => out(`${c.amber("!")} ${msg}`),
  gate: (msg: string) => out(`\n${c.amber("◆ GATE")} ${msg}`),
  line: (msg: string) => out(msg),
  error: (msg: string) => out(`${c.red("✗")} ${msg}`, "err"),
};
