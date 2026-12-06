# Keel

PRD in, reviewed pull request out.

Keel is a CLI built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript). You give it a PRD; it clarifies it, maps which code changes, sizes and designs the work, then (after you approve the plan) builds it in a git worktree with a separate reviewer agent, and opens a PR when you say so.

```
PRD ─▸ Understand ─▸ Map ─▸ Size ─▸ Design ─◆ you approve ─▸ Build ⇄ Review ─▸ commit ─◆ keel pr ─▸ PR
```

Stage order, the plan gate and budgets live in code, not in a prompt. Agents never push, merge or commit: Keel does those itself, and only when you run the command.

## Install

```bash
npm install
npm run build
npm link            # puts `keel` on your PATH
```

You need Node 20+, git, the [GitHub CLI](https://cli.github.com/) (`gh`) for `keel pr`, and credentials for the Agent SDK (for example `ANTHROPIC_API_KEY`; see the SDK docs).

## Use it

In the repo you want Keel to work on:

```bash
keel init                     # writes keel.config.json + conventions.md, adds .keel/ to .gitignore
# edit keel.config.json: your MCP servers, test and lint commands

keel plan docs/saved-carts.md # asks you questions, then writes the plan
#   review .keel/saved-carts/: spec.md, impact-map.md, sizing.md, design.md
#   edit anything you disagree with

keel approve plan             # the gate: nothing is edited before this
keel build                    # builder ⇄ reviewer in .keel/worktrees/saved-carts on branch keel/saved-carts
keel pr                       # Keel pushes the branch and opens the PR

keel status                   # every feature and where it is
keel resume                   # pick up after a crash, a budget stop or a closed laptop
```

`keel plan --yes` skips the questions and records assumptions instead. `--no-mcp` uses only the built-in tools.

## Bring your own MCPs

`keel.config.json` takes MCP servers in the same shape as Claude Code's `.mcp.json`. Keel passes them straight to each stage; prompts describe what they need ("find the callers of this handler"), never a tool name, so you can swap one MCP for another without touching Keel.

```jsonc
{
  "repo": { "path": ".", "baseBranch": "main", "testCommand": "npm test", "lintCommand": "npm run lint" },
  "mcpServers": {
    "code": {
      "command": "npx", "args": ["-y", "your-code-context-mcp"],
      "keel": { "useFor": ["code search", "finding references"] }   // optional hint
    },
    "jira": {
      "type": "http", "url": "https://…",
      "keel": { "stages": ["understand"] }                          // optional: only this stage sees it
    }
  },
  "conventions": "conventions.md",
  "budgets": { "maxTurnsPerStage": 40, "maxBuildTurns": 120, "maxReviewRounds": 3, "maxCostUsd": 15 }
}
```

With no MCP at all, stages fall back to Read, Grep and Glob on the local checkout.

## What each stage can do

| Stage | Tools | Output |
|---|---|---|
| Understand | read-only + MCPs | `questions.md`, `spec.md` |
| Map | read-only + MCPs | `impact-map.md`, `impact-map.json` |
| Size | read-only + MCPs | `sizing.md` |
| Design | read-only + MCPs | `design.md` |
| Build | read, edit, bash (inside its worktree) + MCPs | changes on `keel/<feature>` |
| Review | read-only + MCPs; sees only the diff, plan, conventions and check results | `review-<n>.json` |

A pre-tool hook blocks `git push`, `git commit`, merges, `gh`, destructive git commands and edits outside the worktree.

## Measure it: replay

Every feature you've already shipped is a free test case:

```bash
keel replay old-prd.md --before <commit before the work> --after <merge commit> --no-mcp [--build]
```

Keel checks out the old code, plans the feature from scratch, and scores the impact map against the real diff (file recall and precision, top-level-folder recall). With `--build` it also builds it and compares its diff. Results go to `.keel/<replay>/score.json`.

Use `--no-mcp` unless your MCP can answer for an older commit: an MCP that indexes today's code already contains the answer.

## Change the prompts

Prompts are in `prompts/`. To change one for a single project, copy it to `<project>/.keel/prompts/<name>.md` and edit it there.

## Layout

```
src/cli.ts        commands
src/pipeline.ts   stage order, plan gate, builder ⇄ reviewer loop, PR
src/agent.ts      one stage = one Agent SDK query(), tool access, safety hook
src/config.ts     keel.config.json, per-stage MCP selection
src/state.ts      .keel/<feature>/ files and state.json
src/replay.ts     replay and scoring
prompts/          stage prompts
```
