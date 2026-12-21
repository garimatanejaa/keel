# Keel

[![ci](https://github.com/garimatanejaa/keel/actions/workflows/ci.yml/badge.svg)](https://github.com/garimatanejaa/keel/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@garimatanejaa/keel)](https://www.npmjs.com/package/@garimatanejaa/keel)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)

**PRD or Figma design in, reviewed pull request out.**

Keel is a CLI and Claude Code plugin that takes a product spec, or a design, to a pull request, on Claude, GPT or Gemini. It asks what's unclear, maps which code changes, sizes and designs the work, and stops for your approval. Then a builder agent writes the code in a git worktree while a separate reviewer agent sends it back until it's right.

```mermaid
flowchart LR
  PRD[PRD] --> U[Understand] --> M[Map] --> S[Size] --> D[Design] --> G{you approve}
  G --> B[Build] --> T[Lint + tests] --> R[Review]
  R -- changes --> B
  R -- pass --> C[commit] --> P{keel pr} --> PR[PR]
```

What makes it more than a long prompt:

- **The order is code, not a request.** Stages, the approval gate, budgets and resume points are TypeScript. No model can skip one.
- **The builder is contained.** Its commands run in an OS sandbox without your keys or credential files. Agents never commit, push or open a PR: Keel does, when you say so.
- **The reviewer is independent.** It starts fresh every round and never sees the builder's reasoning. Keel commits only when it passes *and* your tests do.
- **You know what it costs.** Every request is priced, a budget stops a run partway, and prompts are laid out so each stage can reuse the one before from the provider's cache.
- **Every feature you've shipped is a test case.** `keel replay` plans it again from the old code and scores the plan against what really changed.

[Why it's built this way](docs/design.md) · [Benchmark](bench/README.md) · [Changelog](CHANGELOG.md)

## Try it without an API key

```bash
git clone https://github.com/garimatanejaa/keel && cd keel
npm install && npm run demo
```

The demo takes a real PRD to a pull request on a small todo CLI. Only the model's answers are scripted; the tools, sandbox, git and tests are real. The scripted builder's first try has a bug (it accepts 30 February), so you can watch a review round send it back. Part of what it prints:

```text
$ keel build
▸ build  keel/due-dates → /tmp/…/todo-cli/.keel/worktrees/due-dates
  · commands run in bubblewrap: they can write only to the worktree, temp folders and package caches, and can't read credentials
  · checks pass on main before any change

▸ builder · round 1
    …
    Bash npm test
    Bash git commit -am "due dates"
    blocked: Keel commits once the reviewer passes. Leave changes uncommitted.
  · checks: passed

▸ reviewer · round 1  7 file(s) changed
  · changes requested: Impossible dates are accepted, which breaks acceptance criterion 5. (1 blocking)

▸ builder · round 2
    Edit src/dates.js
    Edit test/dates.test.js
    Bash npm test
  · checks: passed

▸ reviewer · round 2  7 file(s) changed
  · pass: All six acceptance criteria are implemented and tested. (0 blocking)
✓ Built and reviewed on keel/due-dates after 2 round(s)
```

## Install

```bash
npm i -g @garimatanejaa/keel
keel --version
```

Or from source, for what's on `main`:

```bash
git clone https://github.com/garimatanejaa/keel && cd keel
npm install && npm install -g .
```

You need Node 22+, git, the [GitHub CLI](https://cli.github.com/) (`gh`) for `keel pr`, and an API key for the model provider you use (see [Pick a model](#pick-a-model)).

**Update:** `keel update` (from source: `git pull && npm install`). Keel also tells you, at most once a day, when a newer version is out (set `KEEL_NO_UPDATE_CHECK=1` to turn that off).

### In Claude Code

```
/plugin marketplace add garimatanejaa/keel
/plugin install keel@keel
```

Then, in any repo: `/keel:plan docs/my-prd.md` (or a [Figma link](#start-from-a-design)), `/keel:approve`, `/keel:build`, `/keel:pr`, `/keel:status`. The plugin drives the same `keel` CLI (install it with npm first), runs the long steps in the background, asks you Keel's questions in the chat, and summarises the plan. It never approves, pushes or opens a PR without you.

## Use it

In the repo you want Keel to work on:

```bash
keel init                     # writes keel.config.json + conventions.md, adds .keel/ to .gitignore
#   check keel.config.json: setup, test and lint commands, your MCP servers

keel plan docs/saved-carts.md # asks you questions, then writes the plan
#   review .keel/saved-carts/: spec.md, impact-map.md, sizing.md, design.md
#   edit anything you disagree with

keel approve plan             # the gate: nothing is edited before this
keel build                    # builder ⇄ reviewer in .keel/worktrees/saved-carts on branch keel/saved-carts
keel pr                       # Keel pushes the branch and opens the PR

keel status                   # every feature, where it is, what it cost, how much came from cache
keel cost                     # cost and prompt-cache use for each step of the latest feature
keel resume                   # pick up after a crash, a budget stop or a closed laptop
keel clean                    # remove the feature's worktree when you're done (the branch stays)
```

- `keel plan --yes` skips the questions and records assumptions instead. `--no-mcp` uses only the built-in tools. `--model openai:gpt-6.2-sol` picks the model for this run.
- Without a terminal (CI, the plugin), `keel plan` stops after writing its questions. Answer with `keel answer <feature> --text "1. … 2. …"` (or `--file`, or `--assume`) and it carries on.
- `keel build` first runs your setup, lint and test commands in the new worktree. If they already fail, no build could pass, so it stops before a model is paid (`--skip-baseline` builds anyway).
- Out of review rounds? Fix the worktree by hand and run `keel build` again: it's checked and reviewed as it is. Or raise `budgets.maxReviewRounds` to give the builder another go.
- Commands exit with 0 when they did what you asked, 2 when Keel stopped early (budget, out of rounds) and 1 on an error.
- Everything Keel prints for a feature also goes to `.keel/<feature>/run.log`.

### Start from a design

No PRD? Give Keel the design, and it writes the PRD first:

```bash
keel plan "https://www.figma.com/design/…?node-id=1-2"   # a Figma link, in quotes
keel plan login.png                                      # or an exported screenshot
keel plan docs/login.md "https://www.figma.com/…"        # or your own PRD with its design
```

In Figma, right-click a screen, or a section with several, and choose **Copy link to selection**. Keel reads the screens and their layers (text, sizes, colours, styles, components), writes `prd.md`, and asks you to check it before anything is built on it. The PRD keeps what the design shows apart from what it doesn't, such as error states, and Keel asks you about those. The builder and the reviewer get the same pictures and layers.

A Figma link needs a token, once: in Figma, **Settings > Security > Personal access tokens**, with read access to file content only. Then `export FIGMA_TOKEN=…`. Figma's tokens last 90 days at most. No Figma desktop app or connector is needed, and a screenshot needs no token.

- Each link uses two of your Figma account's API reads (three for screens full of photos). View and Collab seats [get up to 20 a month](https://developers.figma.com/docs/rest-api/rate-limits/).
- Keel uses up to 8 screens per link, and says which ones it left out.
- The design goes to your model provider, like your code does. The token doesn't, and the builder's commands never see it.
- The reviewer compares the code with the design. It doesn't run the app, so look at the result yourself.
- This is new in 0.5. If a design doesn't come through well, please [open an issue](https://github.com/garimatanejaa/keel/issues).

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

Set it in `keel.config.json` (`"model": "openai:gpt-6.2-sol"`), with `KEEL_MODEL`, or for one run with `--model` on `plan`, `answer`, `build`, `resume` and `replay`. The flag wins over `KEEL_MODEL`, which wins over the config. You can plan on one model and build on another; a stage that switches model starts a fresh conversation, since one provider can't continue another's. `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` and `GOOGLE_GENERATIVE_AI_BASE_URL` point Keel at a proxy or gateway (for Anthropic, with or without the `/v1`).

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

These numbers are from Keel 0.2, before stages shared a session.

### Prompt caching

Providers charge much less for input they've seen before, so Keel makes sure most of it is:

- **Stages share a session.** Questions → spec → map → size → design each fork the previous stage's session, so code an earlier stage read comes from the cache instead of being read again. Builder round 2+ continues round 1 and gets only the review. The reviewer never shares one.
- **Stable prefixes.** Every stage has the same system prompt, and every prompt puts the shared material first in a fixed order, with the stage's own instructions last.
- **Measured.** `keel cost` shows new, cached and written tokens for each step, and `keel status` the cache-hit rate for each feature.

If a session can't be resumed (another machine, another model, a deleted file), Keel starts a fresh one with the full prompt. `"cache": { "reuseSessions": false }` turns reuse off.

### Budgets

When one is reached, Keel stops, even in the middle of a stage, with everything saved. Raise it and `keel resume` carries on from there:

```jsonc
"budgets": {
  "maxCostUsd": 15,        // per feature, plan + build together; checked after every request
  "maxTurnsPerStage": 40,  // per planning or review stage
  "maxBuildTurns": 120,    // per builder round
  "maxReviewRounds": 3     // builder ⇄ reviewer rounds
}
```

## Bring your own MCPs

`keel.config.json` takes MCP servers in the same shape as Claude Code's `.mcp.json`: stdio (`command`, `args`, `env`), `http` or `sse` (`url`, `headers`). Keel connects to them with the AI SDK's MCP client and gives their tools to each stage, named `mcp__<server>__<tool>`; prompts describe what they need ("find the callers of this handler"), never a tool name, so you can swap one MCP for another without touching Keel.

```jsonc
{
  "repo": {
    "path": ".", "baseBranch": "main",
    "setupCommand": "npm ci",                                       // run once in each new worktree
    "testCommand": "npm test", "lintCommand": "npm run lint"
  },
  "mcpServers": {
    "code": {
      "command": "npx", "args": ["-y", "your-code-context-mcp"],
      "keel": { "useFor": ["code search", "finding references"] }   // optional hint
    },
    "jira": {
      "type": "http", "url": "https://…",
      "headers": { "Authorization": "Bearer ${JIRA_TOKEN}" },       // from the environment
      "keel": { "stages": ["understand"], "tools": ["get_*"] }      // optional: only this stage, only these tools
    }
  },
  "model": "anthropic:claude-sonnet-5-5",
  "conventions": "conventions.md",
  "cache": { "reuseSessions": true },
  "build": { "sandbox": "auto", "network": true, "passEnv": [], "passFiles": [] },
  "budgets": { "maxTurnsPerStage": 40, "maxBuildTurns": 120, "maxReviewRounds": 3, "maxCostUsd": 15 }
}
```

The file may have comments, and a misspelt setting is an error. With no MCP at all, stages use Keel's own Read, Grep and Glob on the local checkout. If a server won't start, Keel warns and carries on without it.

An MCP server's tools do whatever that server does: Keel's rules cover its own tools, not theirs. If a server can also write (merge a PR, change a ticket), list the tools you want in `keel.tools`.

## What each stage can do

| Stage | Tools | Output |
|---|---|---|
| Understand | read-only + MCPs | `prd.md` (from a design), `questions.json`, `questions.md`, `spec.md` |
| Map | read-only + MCPs | `impact-map.md`, `impact-map.json` |
| Size | read-only + MCPs | `sizing.md` |
| Design | read-only + MCPs | `design.md` |
| Build | read, edit, bash (inside its worktree) + MCPs | changes on `keel/<feature>` |
| Review | read-only + MCPs; sees only the diff, plan, conventions and check results | `review-<n>.json` |

Read, Grep, Glob, Edit, Write and Bash are Keel's own code, and each one checks Keel's rules before it runs. A read-only stage isn't given Edit, Write or Bash at all. A blocked call is answered with the reason, so the agent can carry on another way.

## Security model

The builder edits files and runs commands, so Keel contains it in layers:

- **OS sandbox.** On macOS (`sandbox-exec`) and on Linux with [bubblewrap](https://github.com/containers/bubblewrap), commands can write only to the worktree, temp folders and package caches. They can't read `~/.ssh`, `~/.aws`, `~/.npmrc`, your repo's `.env` files and other usual places for credentials, or reach the Docker socket. `"sandbox": "required"` refuses to build without one, `"off"` turns it off, and `"network": false` cuts the network, except for servers your tests start themselves.
- **No credentials.** The builder's commands, and your setup, lint and test commands, run without API keys, tokens, an SSH agent or a git credential helper. Hand one over on purpose with `passEnv` (`["MY_REGISTRY_TOKEN"]`) or `passFiles` (`["~/.npmrc"]`).
- **Paths.** File tools refuse paths outside the checkout or worktree (after following symlinks), git's own files, and files that usually hold secrets. The PRD can't be edited; if a command changes it anyway, Keel puts it back.
- **Commands.** A shell parser reads each command before it runs, through quotes, loops, substitutions, here-documents and wrappers like `env` or `xargs`. It allows only git commands that look, and blocks `gh`, `sudo`, `eval` and changes outside the worktree. This is a guardrail that explains itself to the agent, not the boundary: a shell can always say things another way.
- **Keel's own git.** It runs with hooks off, and only after checking that the worktree still belongs to your repo, so nothing the builder left behind runs with your credentials.

Without a sandbox (Windows, or Linux without bubblewrap) Keel says so and goes on with the other layers. If bubblewrap is installed but Keel says it doesn't work, your system probably blocks unprivileged user namespaces, as Ubuntu 24.04 does by default; `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` allows them until the next restart.

What it doesn't cover: with the network on, a command can send out anything it *can* read, such as your source code. Use `"network": false` if your setup command has already installed everything.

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
npm test          # builds, then runs everything, from unit tests to a full PRD → PR run
npm run lint
npm run demo      # the full run again, to watch
npm run dev -- plan prd.md
scripts/live-run.sh anthropic:claude-sonnet-5-5 out/   # a real run on examples/todo-cli (needs the API key)
```

`npm test` needs no key and costs nothing. A scripted model stands in for the real one, behind each provider's own HTTP format; the worktrees, tools, sandbox, checks and git work are real. CI runs it on Linux and macOS, on Node 22 and 24.

Runs on real models are in the **live** workflow (Actions tab → live → Run workflow), with `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` as Actions secrets: `smoke` plans and builds the example on each provider and records it, `bench` runs the benchmark. Each run has a cost cap, and nothing is pushed or published.

Releases: see [RELEASING.md](RELEASING.md). Pushing a new version to `main` publishes `@garimatanejaa/keel` to npm.

```
src/cli.ts        commands
src/plan.ts       questions → spec → map → size → design, and the gate
src/build.ts      builder ⇄ reviewer loop in a worktree
src/pr.ts         pushing the branch and opening the PR
src/replay.ts     replay and scoring
src/screens.ts    a feature's design: Figma links and images, and how stages see them
src/figma.ts      reading Figma's API: pictures of screens, and their layers as text
src/steps.ts      one step of either: budget, session, cost, JSON answers
src/agent.ts      one stage = one AI SDK tool loop
src/models.ts     providers, --model parsing, prices
src/tools.ts      Read, Grep, Glob, Edit, Write, Bash and the rules they check
src/shell.ts      shell parser and the command rules
src/sandbox.ts    scrubbed environment and OS sandbox
src/git.ts        the git work Keel does itself
src/mcp.ts        MCP servers from keel.config.json
src/config.ts     keel.config.json
src/state.ts      .keel/<feature>/ files and state.json
prompts/          stage prompts
demo/             the scripted model behind `npm run demo` and the end-to-end test
bench/            replay benchmark: cases, PRDs, results
examples/         todo-cli and its PRD, for the demo and live runs
skills/           Claude Code plugin commands (/keel:plan, …)
.claude-plugin/   plugin + marketplace manifests (this repo is both)
```
