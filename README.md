# Keel

[![ci](https://github.com/garimatanejaa/keel/actions/workflows/ci.yml/badge.svg)](https://github.com/garimatanejaa/keel/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@garimatanejaa/keel)](https://www.npmjs.com/package/@garimatanejaa/keel)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)

PRD in, reviewed pull request out.

Keel is a CLI and Claude Code plugin built on [Vercel's AI SDK](https://ai-sdk.dev), so it runs on Claude, GPT or Gemini. Give it a PRD: it asks you what's unclear, maps which code changes, sizes and designs the work, then (after you approve the plan) builds it in a git worktree with a separate reviewer agent, and opens the PR when you say so.

```mermaid
flowchart LR
  PRD[PRD] --> U[Understand] --> M[Map] --> S[Size] --> D[Design] --> G{you approve}
  G --> B[Build] --> R[Review]
  R -- changes --> B
  R -- pass --> C[commit] --> P{keel pr} --> PR[PR]
```

Stage order, the plan gate and budgets live in code, not in a prompt. Agents never push, merge, commit or edit your PRD: Keel does the git work itself, and only when you run the command. The builder's commands run without your API keys or tokens, inside an OS sandbox where one is available (see [Security model](#security-model)).

**Why it's built this way:** [docs/design.md](docs/design.md). **How well it plans:** [bench/](bench/README.md).

## Install

```bash
npm i -g @garimatanejaa/keel
keel --version
```

Or straight from GitHub (it builds itself on install):

```bash
npm i -g github:garimatanejaa/keel
```

You need Node 22+, git, the [GitHub CLI](https://cli.github.com/) (`gh`) for `keel pr`, and an API key for the model provider you use (see [Pick a model](#pick-a-model)).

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

- `keel plan --yes` skips the questions and records assumptions instead. `--no-mcp` uses only the built-in tools. `--model openai:gpt-6.2-sol` picks the model for this run.
- Without a terminal (CI, the plugin), `keel plan` stops after writing its questions. Answer with `keel answer <feature> --text "1. … 2. …"` (or `--file`, or `--assume`) and it carries on.
- Everything Keel prints for a feature also goes to `.keel/<feature>/run.log`.

### Editing the plan

The plan files are plain markdown: edit them before `keel approve plan`. At the gate Keel notices which files you changed, and the builder and reviewer are told that `design.md` is the final word wherever it disagrees with `spec.md` or the impact map. If you edit `impact-map.md`, update `impact-map.json` too: replay scores the JSON.

The design can plan changes the map didn't, such as generalising a helper in another file. Keel adds those files to the impact map itself, under **Added by design**, so the map always matches what will be built and replay scores stay fair. Files the map lists but the design never mentions are pointed out at the end of planning, not removed.

## Pick a model

Keel talks to every provider through Vercel's AI SDK. A model is written `<provider>:<model>`:

| Provider | Example | API key |
|---|---|---|
| Anthropic | `anthropic:claude-sonnet-5-5` (the default) | `ANTHROPIC_API_KEY` |
| OpenAI | `openai:gpt-6.2-sol` | `OPENAI_API_KEY` |
| Google | `google:gemini-3.5-flash` | `GOOGLE_GENERATIVE_AI_API_KEY` (or `GEMINI_API_KEY`) |

Set it in `keel.config.json` (`"model": "openai:gpt-6.2-sol"`), with `KEEL_MODEL`, or for one run with `--model` on `plan`, `answer`, `build`, `resume` and `replay`. The flag wins over `KEEL_MODEL`, which wins over the config. You can plan on one model and build on another; a stage that switches model starts a fresh conversation, since one provider can't continue another's. `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` and `GOOGLE_GENERATIVE_AI_BASE_URL` point Keel at a proxy or gateway.

## What it costs

Keel counts the tokens of every model request (new input, cache reads, cache writes, output) and prices them from its list of standard API prices for the common Claude, GPT and Gemini models. It adds them up per feature and shows them as it goes, in `state.json`, `keel status` and `keel cost`. Prices change and some providers charge more for very long prompts, so treat the figures as estimates. To fix a price or add a model, set it in USD per million tokens:

```jsonc
"pricing": {
  "openai:gpt-6.2-sol": { "input": 2, "output": 10, "cacheRead": 0.1 },
  "anthropic:claude-sonnet-5-5": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5 }
}
```

For a model with no price, Keel still counts tokens but shows $0 and warns that `budgets.maxCostUsd` can't stop the run.

**A real run on Claude: adding Pong as a 10th game to [pocket-box](https://github.com/garimatanejaa/pocket-box)** (a small Node terminal-games repo, about 3,300 lines of JavaScript, no MCP):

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
- **The model** (see [Pick a model](#pick-a-model)).

### Prompt caching

Every provider caches repeated prompt prefixes: OpenAI and Gemini do it on their own, and Keel turns it on for Anthropic. Keel is built so the cache actually gets hit:

- **Stages share a session.** Questions → spec → map → size → design each fork the previous stage's session, so code an earlier stage read is still in context and comes from the cache instead of being read again. Builder round 2+ continues round 1's session and gets only the review, not the whole plan again. Sessions are saved as JSON in `.keel/sessions/`.
- **The reviewer never shares one.** It always starts fresh, so it can't see the builder's reasoning.
- **Stable prefixes.** Every stage uses the same system prompt, and every prompt puts the shared material first in a fixed order (PRD, answers, spec, impact map, sizing, design, conventions), with the stage's own instructions last.
- **Measured, not assumed.** Keel records input, cached, cache-written and output tokens for every step. `keel cost` shows them per step and `keel status` shows the cache-hit rate per feature. A resumed session is charged only for the requests it made itself.

If a session can't be resumed (another machine, a deleted `.keel/sessions/` file, another model, or the provider refuses the history), Keel starts a fresh one with the full prompt. To turn reuse off: `"cache": { "reuseSessions": false }` in `keel.config.json`.

Note: the Pong numbers above are from Keel 0.2, on Claude through the Claude Agent SDK, before session reuse.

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

`keel.config.json` takes MCP servers in the same shape as Claude Code's `.mcp.json`: stdio (`command`, `args`, `env`), `http` or `sse` (`url`, `headers`). Keel connects to them with the AI SDK's MCP client and gives their tools to each stage, named `mcp__<server>__<tool>`; prompts describe what they need ("find the callers of this handler"), never a tool name, so you can swap one MCP for another without touching Keel.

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
  "model": "anthropic:claude-sonnet-5-5",
  "conventions": "conventions.md",
  "cache": { "reuseSessions": true },
  "build": { "sandbox": "auto", "network": true, "passEnv": [] },
  "budgets": { "maxTurnsPerStage": 40, "maxBuildTurns": 120, "maxReviewRounds": 3, "maxCostUsd": 15 }
}
```

With no MCP at all, stages use Keel's own Read, Grep and Glob on the local checkout. If a server won't start, Keel warns and carries on without it.

## What each stage can do

| Stage | Tools | Output |
|---|---|---|
| Understand | read-only + MCPs | `questions.json`, `questions.md`, `spec.md` |
| Map | read-only + MCPs | `impact-map.md`, `impact-map.json` |
| Size | read-only + MCPs | `sizing.md` |
| Design | read-only + MCPs | `design.md` |
| Build | read, edit, bash (inside its worktree) + MCPs | changes on `keel/<feature>` |
| Review | read-only + MCPs; sees only the diff, plan, conventions and check results | `review-<n>.json` |

Keel's tools (Read, Grep, Glob, and for the builder Edit, Write, Bash) are its own code, and each one checks Keel's rules before it runs: no `git push`, `git commit`, merges, `gh` or destructive git commands, no reads or edits outside the checkout or worktree, and no edit to the PRD. A read-only stage isn't given Edit, Write or Bash at all. A blocked call is answered with the reason, so the agent can carry on another way.

## Security model

The builder edits files and runs commands, so Keel contains it in layers:

- **Paths.** Every file tool refuses paths outside the checkout or worktree (after following symlinks) and any edit to the PRD.
- **Commands.** Before a command runs, Keel parses it (through `&&`, pipes, `$(…)`, backticks and `bash -c`) and blocks git push, commit, merge and history rewrites, `gh`, `sudo`, `eval`, and `cd`, `rm`, `cp` or redirects that leave the worktree. The agent is told why, so it can do the job another way. This is a guardrail, not the boundary: a shell can always say things another way.
- **No credentials.** The builder's commands, and your lint and test commands after them, run without API keys, tokens or SSH agent, and git and gh can't prompt for any. Pass one through on purpose with `"build": { "passEnv": ["MY_REGISTRY_TOKEN"] }`.
- **OS sandbox.** On macOS (`sandbox-exec`) and on Linux with [bubblewrap](https://github.com/containers/bubblewrap) installed, commands run with the filesystem read-only except the worktree, temp folders and package caches. `"sandbox": "required"` refuses to build without one, `"off"` turns it off, and `"network": false` cuts the network too.

More in [docs/design.md](docs/design.md#4-keels-own-tools-and-a-security-model-in-layers).

The prompts also ask for clean, DRY code: search before writing a helper, and when an existing helper almost fits, generalise it instead of writing a parallel copy. The reviewer treats a near-copy as a major issue.

## Measure it: replay

Every feature you've already shipped is a free test case:

```bash
keel replay old-prd.md --before <commit before the work> --after <merge commit> --no-mcp [--build]
```

Keel checks out the old code, plans the feature from scratch, and scores the impact map against the real diff (file recall and precision, top-level-folder recall). With `--build` it also builds it and compares its diff. Results go to `.keel/<replay>/score.json`.

Use `--no-mcp` unless your MCP can answer for an older commit: an MCP that indexes today's code already contains the answer.

[`bench/`](bench/README.md) turns replay into a benchmark: eight shipped features from three public repos, replayed on Claude, GPT and Gemini, with recall, precision, cost and cache use per model.

## Change the prompts

Prompts are in `prompts/`. To change one for a single project, copy it to `<project>/.keel/prompts/<name>.md` and edit it there.

## Develop

```bash
npm install
npm test          # builds, then runs unit + CLI tests (no model calls)
npm run dev -- plan prd.md
scripts/live-run.sh anthropic:claude-sonnet-5-5 out/   # a real run on examples/todo-cli (needs the API key)
```

`npm test` never calls a model: a fake one answers each stage, so the guard, sandbox, sessions, costs, budgets and a real builder ⇄ reviewer round are all tested offline. Real-model runs live in the **live** workflow (Actions tab → live → Run workflow), which reads `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` from the repo's Actions secrets: `smoke` plans and builds the example on each provider and records it, `bench` runs the benchmark. Each run has a cost cap, and nothing is pushed or published.

Releases: see [RELEASING.md](RELEASING.md). Pushing a new version to `main` publishes `@garimatanejaa/keel` to npm.

```
src/cli.ts        commands
src/pipeline.ts   stage order, plan gate, builder ⇄ reviewer loop, PR
src/agent.ts      one stage = one AI SDK tool loop, saved sessions, cost per request
src/models.ts     providers, --model parsing, prices
src/tools.ts      Read, Grep, Glob, Edit, Write, Bash and the rules they check
src/sandbox.ts    scrubbed environment and OS sandbox for the builder's commands
src/mcp.ts        MCP servers from keel.config.json
src/config.ts     keel.config.json, per-stage MCP selection
src/state.ts      .keel/<feature>/ files and state.json
src/replay.ts     replay and scoring
src/update.ts     update notice and `keel update`
src/usage.ts      token, cost and cache accounting
prompts/          stage prompts
bench/            replay benchmark: cases, PRDs, results
examples/         todo-cli and its PRD, for live runs
docs/design.md    why it's built this way
skills/           Claude Code plugin commands (/keel:plan, …)
.claude-plugin/   plugin + marketplace manifests (this repo is both)
```
