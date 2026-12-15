import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE } from "./config.js";
import { DEFAULT_MODEL } from "./models.js";
import { git, isGitRepo } from "./git.js";
import { log } from "./log.js";

/** `keel init`: write a starter config and conventions file. Never overwrites. */
export function init(root: string) {
  if (!isGitRepo(root)) log.warn("This folder isn't a git repo. Set repo.path in keel.config.json to the repo Keel should work on.");

  let testCommand: string | undefined;
  let lintCommand: string | undefined;
  const pkg = join(root, "package.json");
  if (existsSync(pkg)) {
    const scripts = JSON.parse(readFileSync(pkg, "utf8")).scripts ?? {};
    if (scripts.test) testCommand = "npm test";
    if (scripts.lint) lintCommand = "npm run lint";
  }

  let baseBranch = "main";
  try {
    baseBranch = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "");
  } catch {
    /* no remote HEAD: keep main */
  }

  const config = {
    $comment:
      "Add MCP servers in the same shape as Claude Code's .mcp.json, e.g. \"code\": { \"command\": \"npx\", \"args\": [\"-y\", \"<your-mcp>\"], \"keel\": { \"useFor\": [\"code search\"] } }. With none, Keel uses Read/Grep/Glob. model is \"<provider>:<model>\": anthropic (ANTHROPIC_API_KEY), openai (OPENAI_API_KEY) or google (GOOGLE_GENERATIVE_AI_API_KEY).",
    model: DEFAULT_MODEL,
    repo: { path: ".", baseBranch, ...(testCommand && { testCommand }), ...(lintCommand && { lintCommand }) },
    mcpServers: {},
    conventions: "conventions.md",
    budgets: { maxTurnsPerStage: 40, maxBuildTurns: 120, maxReviewRounds: 3, maxCostUsd: 15 },
  };

  write(join(root, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n");
  write(
    join(root, "conventions.md"),
    `# Conventions

The reviewer checks every diff against this file. Keep rules short and checkable.

## Reuse
- Search for an existing helper (via MCP or grep) before writing a new one.
- No copy-pasted blocks of more than a few lines: extract a function.

## Code
- Match the naming and folder structure of the surrounding code.
- Handle errors explicitly; no silent catches.

## Tests
- Every behaviour change has a test. Tests describe behaviour, not implementation.
`,
  );

  const gitignore = join(root, ".gitignore");
  const current = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  if (!current.split("\n").some((l) => l.trim() === ".keel/" || l.trim() === ".keel")) {
    appendFileSync(gitignore, `${current && !current.endsWith("\n") ? "\n" : ""}.keel/\n`);
    log.ok("Added .keel/ to .gitignore");
  }
  log.ok("Ready. Edit keel.config.json (your MCPs, test and lint commands), then run `keel plan <prd.md>`.");
}

function write(file: string, content: string) {
  if (existsSync(file)) {
    log.warn(`${file} already exists, left as is.`);
    return;
  }
  writeFileSync(file, content);
  log.ok(`Wrote ${file}`);
}
