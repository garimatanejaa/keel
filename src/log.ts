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

export const log = {
  stage: (name: string, detail = "") => console.log(`\n${c.teal("▸")} ${c.bold(name)}${detail ? c.dim(`  ${detail}`) : ""}`),
  step: (msg: string) => console.log(`  ${c.dim("·")} ${msg}`),
  tool: (msg: string) => console.log(`    ${c.dim(msg)}`),
  ok: (msg: string) => console.log(`${c.green("✓")} ${msg}`),
  warn: (msg: string) => console.log(`${c.amber("!")} ${msg}`),
  gate: (msg: string) => console.log(`\n${c.amber("◆ GATE")} ${msg}`),
  error: (msg: string) => console.error(`${c.red("✗")} ${msg}`),
};
