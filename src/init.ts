import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE } from "./config.js";
import { detectCommands } from "./detect.js";
import { DEFAULT_MODEL } from "./models.js";
import { currentBranch, git, isGitRepo } from "./git.js";
import { log } from "./log.js";

/** `keel init`: write a starter config and conventions file. Never overwrites. */
export function init(root: string) {
  if (!isGitRepo(root)) log.warn("This folder isn't a git repo. Set repo.path in keel.config.json to the repo Keel should work on.");

  const commands = detectCommands(root);
  if (!commands.testCommand) log.warn("Found no test command. Set repo.testCommand in keel.config.json: without one, nothing but the reviewer checks a build.");

  const config = {
    $comment:
      "Add MCP servers in the same shape as Claude Code's .mcp.json, e.g. \"code\": { \"command\": \"npx\", \"args\": [\"-y\", \"<your-mcp>\"], \"keel\": { \"useFor\": [\"code search\"] } }. With none, Keel uses Read/Grep/Glob. model is \"<provider>:<model>\": anthropic (ANTHROPIC_API_KEY), openai (OPENAI_API_KEY) or google (GOOGLE_GENERATIVE_AI_API_KEY).",
    model: DEFAULT_MODEL,
    repo: { path: ".", baseBranch: defaultBranch(root), ...commands },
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
  log.ok("Ready. Check keel.config.json (setup, test and lint commands, your MCPs), then run `keel plan <prd.md>`.");
}

/** The remote's default branch, else main or master if there is one, else whatever is checked out. */
function defaultBranch(root: string): string {
  try {
    return git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "");
  } catch {
    /* no remote, or it was never fetched */
  }
  for (const name of ["main", "master"]) {
    try {
      git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
      return name;
    } catch {
      /* not this one */
    }
  }
  return currentBranch(root) ?? "main";
}

function write(file: string, content: string) {
  if (existsSync(file)) {
    log.warn(`${file} already exists, left as is.`);
    return;
  }
  writeFileSync(file, content);
  log.ok(`Wrote ${file}`);
}
