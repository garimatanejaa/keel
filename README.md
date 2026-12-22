# Keel

PRD in, reviewed pull request out.

Keel is a CLI and Claude Code plugin built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript). Give it a PRD: it asks you what's unclear, maps which code changes, sizes and designs the work, then (after you approve the plan) builds it in a git worktree with a separate reviewer agent, and opens the PR when you say so.

```
PRD ─▸ Understand ─▸ Map ─▸ Size ─▸ Design ─◆ you approve ─▸ Build ⇄ Review ─▸ commit ─◆ keel pr ─▸ PR
```

Stage order, the plan gate and budgets live in code, not in a prompt. Agents never push, merge, commit or edit your PRD: Keel does the git work itself, and only when you run the command.

## Install

```bash
npm i -g @garimatanejaa/keel
keel --version
```

Or straight from GitHub (it builds itself on install):

```bash
npm i -g github:garimatanejaa/keel
```

You need Node 20+, git, the [GitHub CLI](https://cli.github.com/) (`gh`) for `keel pr`, and credentials for the Agent SDK (for example `ANTHROPIC_API_KEY`; see the SDK docs).

**Update:** `keel update` (or re-run the GitHub install above). Keel also tells you, at most once a day, when a newer version is out (set `KEEL_NO_UPDATE_CHECK=1` to turn that off).

### In Claude Code

```
/plugin marketplace add garimatanejaa/keel
/plugin install keel@keel
```

Then, in any repo: `/keel:plan docs/my-prd.md`, `/keel:approve`, `/keel:build`, `/keel:pr`, `/keel:status`. The plugin drives the same `keel` CLI (install it with npm first), runs the long steps in the background, asks you Keel's questions in the chat, and summarises the plan. It never approves, pushes or opens a PR without you.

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

keel status                   # every feature, where it is, what it cost, how much came from cache
keel cost                     # cost and prompt-cache use for each step of the latest feature
keel resume                   # pick up after a crash, a budget stop or a closed laptop
```

- `keel plan --yes` skips the questions and records assumptions instead. `--no-mcp` uses only the built-in tools.
- Without a terminal (CI, the plugin), `keel plan` stops after writing its questions. Answer with `keel answer <feature> --text "1. … 2. …"` (or `--file`, or `--assume`) and it carries on.
- Everything Keel prints for a feature also goes to `.keel/<feature>/run.log`.

### Editing the plan

The plan files are plain markdown: edit them before `keel approve plan`. At the gate Keel notices which files you changed, and the builder and reviewer are told that `design.md` is the final word wherever it disagrees with `spec.md` or the impact map. If you edit `impact-map.md`, update `impact-map.json` too: replay scores the JSON.

The design can plan changes the map didn't, such as generalising a helper in another file. Keel adds those files to the impact map itself, under **Added by design**, so the map always matches what will be built and replay scores stay fair. Files the map lists but the design never mentions are pointed out at the end of planning, not removed.

## What it costs

Keel runs on the Agent SDK, which reports the cost of every stage. Keel adds it up per feature and shows it as it goes, in `state.json` and in `keel status`. The figures are what the SDK reports as `total_cost_usd`, worked out at API prices; if your SDK credentials bill differently, your actual charge may differ.

**A real run: adding Pong as a 10th game to [pocket-box](https://github.com/garimatanejaa/pocket-box)** (a small Node terminal-games repo, about 3,300 lines of JavaScript, no MCP):

| Step | What happened | Cost |
|---|---|---|
| Plan | 4 questions answered, a spec with 33 acceptance criteria, an impact map of 10 files, sizing, design. About 10 minutes | $1.17 |
| Build + review | 1 builder round and 1 reviewer round. 10 files changed (+613 / −17), including a generalised paddle helper; all 80 tests pass | $0.76 |
| **Total** | PRD to a reviewed branch ready for `keel pr` | **$1.93** |

**What to expect.** That's one data point, so treat these as rough ranges, not quotes:

| Feature | Plan | Build + review | Total |
|---|---|---|---|
| Small, in a small repo (like Pong) | $1–2 | $0.50–2 | **$2–4** |
| Medium, touching a few modules of a bigger codebase | $2–5 | $2–8 | **$4–13** |
| Large, across services | Split it into several PRDs first | | |

What drives the cost:
- **How much code the agents read.** Bigger codebases mean more reading in Map and Design. A good code-search MCP usually reads less than grepping.
- **Review rounds.** Each extra builder ⇄ reviewer round costs roughly another build round. Clear conventions and a precise design keep it to one.
- **Replays** cost the same as a plan, plus a build if you pass `--build`.
- **The model** (`"model"` in `keel.config.json`).

### Prompt caching

The Agent SDK caches prompts automatically; Keel is built so the cache actually gets hit:

- **Stages share a session.** Questions → spec → map → size → design each fork the previous stage's session, so code an earlier stage read is still in context and comes from the cache instead of being read again. Builder round 2+ continues round 1's session and gets only the review, not the whole plan again.
- **The reviewer never shares one.** It always starts fresh, so it can't see the builder's reasoning.
- **Stable prefixes.** Every stage uses the same system prompt, and every prompt puts the shared material first in a fixed order (PRD, answers, spec, impact map, sizing, design, conventions), with the stage's own instructions last.
- **Measured, not assumed.** Keel records input, cached, cache-written and output tokens for every step. `keel cost` shows them per step and `keel status` shows the cache-hit rate per feature. When a session is resumed, the SDK's totals include the earlier spend, so Keel charges only what each step added.

If a session can't be resumed (another machine, a deleted transcript), Keel starts a fresh one with the full prompt. To turn reuse off: `"cache": { "reuseSessions": false }` in `keel.config.json`.

Note: the Pong numbers above are from Keel 0.2, before session reuse.

**Budgets** stop Keel before it surprises you. When one is hit, Keel stops cleanly and `keel resume` carries on after you raise it:

```jsonc
"budgets": {
  "maxCostUsd": 15,        // per feature, plan + build together
  "maxTurnsPerStage": 40,  // per planning or review stage
  "maxBuildTurns": 120,    // per builder round
  "maxReviewRounds": 3
}
```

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
  "cache": { "reuseSessions": true },
  "budgets": { "maxTurnsPerStage": 40, "maxBuildTurns": 120, "maxReviewRounds": 3, "maxCostUsd": 15 }
}
```

`testCommand` and `lintCommand` run in your shell, on code the builder has just written. The first `keel build` in a repo shows them and asks, and it asks again if they change. Without a terminal (for example `/keel:build`), run `keel allow-checks` yourself first. In CI set `KEEL_ALLOW_CHECKS=1`. This approves the command line, not what it calls: the builder can still change your test scripts, and there is no sandbox.

With no MCP at all, stages fall back to Read, Grep and Glob on the local checkout.

## What each stage can do

| Stage | Tools | Output |
|---|---|---|
| Understand | read-only + MCPs | `questions.json`, `questions.md`, `spec.md` |
| Map | read-only + MCPs | `impact-map.md`, `impact-map.json` |
| Size | read-only + MCPs | `sizing.md` |
| Design | read-only + MCPs | `design.md` |
| Build | read, edit, bash (inside its worktree) + MCPs | changes on `keel/<feature>` |
| Review | read-only + MCPs; sees only the diff, plan, conventions and check results | `review-<n>.json` |

A pre-tool hook blocks `git push`, `git commit`, merges, `gh`, destructive git commands, edits outside the worktree, and any edit to the PRD.

The prompts also ask for clean, DRY code: search before writing a helper, and when an existing helper almost fits, generalise it instead of writing a parallel copy. The reviewer treats a near-copy as a major issue.

## Measure it: replay

Every feature you've already shipped is a free test case:

```bash
keel replay old-prd.md --before <commit before the work> --after <merge commit> --no-mcp [--build]
```

Keel checks out the old code, plans the feature from scratch, and scores the impact map against the real diff (file recall and precision, top-level-folder recall). With `--build` it also builds it and compares its diff. Results go to `.keel/<replay>/score.json`.

Use `--no-mcp` unless your MCP can answer for an older commit: an MCP that indexes today's code already contains the answer.

## Change the prompts

Prompts are in `prompts/`. To change one for a single project, copy it to `<project>/.keel/prompts/<name>.md` and edit it there.

## Develop

```bash
npm install
npm test          # builds, then runs unit + CLI tests (no model calls)
npm run dev -- plan prd.md
```

Releases: see [RELEASING.md](RELEASING.md). Pushing a new version to `main` publishes `@garimatanejaa/keel` to npm.

```
src/cli.ts        commands
src/pipeline.ts   stage order, plan gate, builder ⇄ reviewer loop, PR
src/agent.ts      one stage = one Agent SDK query(), tool access, safety hook
src/config.ts     keel.config.json, per-stage MCP selection
src/state.ts      .keel/<feature>/ files and state.json
src/replay.ts     replay and scoring
src/update.ts     update notice and `keel update`
src/usage.ts      token, cost and cache accounting
prompts/          stage prompts
skills/           Claude Code plugin commands (/keel:plan, …)
.claude-plugin/   plugin + marketplace manifests (this repo is both)
```
