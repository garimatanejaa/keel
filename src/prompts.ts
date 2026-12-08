import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEEL_DIR } from "./state.js";

/**
 * Prompts ship in prompts/*.md. Drop a file with the same name into
 * <project>/.keel/prompts/ to override one without touching Keel.
 */
const BUILTIN = fileURLToPath(new URL("../prompts/", import.meta.url));

export function prompt(root: string, name: string, vars: Record<string, string>): string {
  const override = join(root, KEEL_DIR, "prompts", `${name}.md`);
  const file = existsSync(override) ? override : join(BUILTIN, `${name}.md`);
  const template = readFileSync(file, "utf8");
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in vars)) throw new Error(`Prompt ${name}.md uses {{${key}}} but Keel didn't provide it.`);
    return vars[key];
  });
}

/**
 * The material a stage works from, always in this order and with the same tags, before the stage's
 * instructions. A fixed order means consecutive stages share the longest possible prompt prefix,
 * which is what the prompt cache can reuse.
 */
const PARTS = [
  ["prd", "prd"],
  ["answers", "questions-and-answers"],
  ["spec", "spec"],
  ["impact", "impact-map"],
  ["sizing", "sizing"],
  ["design", "design"],
  ["conventions", "conventions"],
] as const;

export type ContextParts = Partial<Record<(typeof PARTS)[number][0], string>>;

export function context(parts: ContextParts): string {
  return PARTS.filter(([key]) => parts[key] !== undefined)
    .map(([key, tag]) => `<${tag}>\n${String(parts[key]).trim()}\n</${tag}>`)
    .join("\n\n");
}
