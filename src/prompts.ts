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
