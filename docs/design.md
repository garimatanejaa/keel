# Keel: design notes

Why Keel is built the way it is, and what each choice costs. The code is the reference; this explains the reasons behind it.

## The problem

A coding agent given a product spec and a repo can usually write *something*. The hard parts are around it: making sure the agent understood the spec before it writes code, keeping a person in control of what gets built, getting an honest review, and knowing what it all cost. Keel treats "PRD in, reviewed PR out" as a pipeline with gates, not as one long agent session.

```mermaid
flowchart LR
  PRD[PRD] --> U[Understand<br/>questions + spec]
  U --> M[Map<br/>impact map]
  M --> S[Size]
  S --> D[Design]
  D --> G{You approve<br/>the plan}
  G --> B[Build<br/>in a git worktree]
  B --> C[Lint + tests]
  C --> R[Review<br/>fresh session]
  R -- changes requested --> B
  R -- pass + checks green --> K[Keel commits]
  K --> P{keel pr}
  P --> PR[Pull request]
```

## 1. Stage order lives in code, not in a prompt

One agent with a long prompt ("first ask questions, then plan, then build…") can skip steps, merge them or loop. Keel runs each stage as its own tool loop (`src/agent.ts`) and puts the order, the plan gate and the budgets in plain TypeScript (`src/plan.ts`, `src/build.ts`). That gives:

- **A real gate.** Nothing in the repo changes before `keel approve plan`. It's an `if`, not an instruction the model might ignore.
- **Resumability.** Each stage writes its output to `.keel/<feature>/` and updates `state.json`, so a crash, a budget stop or a closed laptop resumes at the stage that didn't finish (`keel resume`), in the session it had if there is one.
- **Least privilege per stage.** Planning stages and the reviewer get only Read, Grep and Glob. Only the builder gets Edit, Write and Bash.

The cost is less flexibility: a stage can't decide to skip ahead. For PRD-sized work that's the point.

## 2. The person edits the plan, and the plan wins

The plan is plain markdown (`spec.md`, `impact-map.md`, `sizing.md`, `design.md`). At the gate Keel hashes the files to notice which ones the person changed, and the builder and reviewer are told that `design.md` is the final word wherever it disagrees with the spec or the map. When the design plans changes the map didn't list, Keel adds those files to the impact map itself, so the map always describes what will be built and replay scores stay fair.

### Starting from a design

A frontend team often has a Figma file and no PRD. Given only a design, Keel writes the PRD as an extra first step, and everything after it is the same pipeline.

- **A PRD, not a shortcut past it.** The design could go straight into the spec. But a picture answers *what it looks like* and is silent on *what happens when it fails*, and a written PRD makes that gap visible while it's cheap. The prompt keeps "what the screens show" apart from "not in the design", and the questions start from the second list.
- **Nobody has read it yet.** So the first question is always whether that PRD is right. It isn't a new gate: the answer travels with the others, and edits to the file count, because every stage gets the current text.
- **Figma's REST API, not its MCP server.** The hosted MCP server only lets in clients from Figma's own catalogue, and the local one needs the desktop app and a paid seat. A read-only personal token works for any tool. The cost: Keel turns Figma's layers into text itself (`src/figma.ts`), and has to live within two requests per link, since a View seat gets 20 a month.
- **Pictures and layers.** The picture shows the layout; the layers give exact text, sizes, colours and the names of styles and components, which are what the code has to match. Both open every *new* session and are never repeated in a continued one, so they're paid for once per conversation and cached after that.

What it doesn't do: run the app and compare a screenshot with the design. The reviewer judges the code, and is told to say what it can't judge.

## 3. A builder and a separate reviewer

The reviewer never continues the builder's session. It starts fresh, sees only the plan, the conventions, the diff and the lint/test results, and returns a JSON verdict with issues by severity. A reviewer that has read the builder's reasoning tends to agree with it. Keel commits only when the verdict is `pass`, no blocking issue is listed **and** the checks are green: the verdict is the model's, but the rule is code. It stops after `maxReviewRounds`; after that, a person can fix the worktree by hand and have it reviewed as it is.

The reviewer's diff is taken against the commit the branch started from, not the branch's current tip. Teammates keep committing while Keel builds, and their work would otherwise show up as deletions.

A model sometimes ends an answer with JSON that doesn't parse or doesn't fit. Each answer is checked against a schema, and the agent is told what's wrong and asked once more in the same session, which costs a fraction of running the stage again.

Agents never commit, push, merge or call GitHub. Keel does the git work itself, and only `keel pr` pushes.

## 4. Keel's own tools, and a security model in layers

Since the move to Vercel's AI SDK (section 7), Read, Grep, Glob, Edit, Write and Bash are Keel's own code (`src/tools.ts`), so the rules travel with the tools and no provider can get around them.

| Layer | What it does | What it isn't |
|---|---|---|
| OS sandbox (`src/sandbox.ts`) | `sandbox-exec` on macOS, bubblewrap on Linux. The filesystem is read-only except the worktree, temp folders and package caches; the usual credential files and the Docker socket are hidden. `build.sandbox: required` refuses to build without one; `build.network: false` cuts the network, except for servers the tests start themselves | Available on Windows, or on Linux without bubblewrap (Keel warns) |
| No credentials | The builder's commands, and the setup, lint and test commands, get an environment without API keys, tokens, agent sockets, URLs with passwords or git credential helpers | A way to hide what's in the repo itself |
| Path rules (`src/paths.ts`) | File tools resolve paths, following symlinks even when they dangle, and refuse anything outside the checkout or worktree, git's own files, secret-looking files and the PRD | A limit on Bash: that's the sandbox's job |
| Command check (`src/shell.ts`) | A small shell parser finds every program a command would run, through quotes, loops, substitutions, here-documents and wrappers like `env`, `timeout`, `xargs` and `find -exec`. git is an allowlist of commands that look | A security boundary. It explains itself to the agent, which can then do the job another way; a shell can always say things another way |

Three choices worth explaining:

- **A parser instead of patterns.** The first version split commands on `;` and `&&`. It missed `for …; do git push; done` and refused `grep "eval|source"`. False refusals matter as much as misses, because each one costs the agent a turn.
- **Installed isn't the same as working.** Some systems ship bubblewrap but forbid the user namespaces it needs, and then every command fails. Keel tries the sandbox once before a build and falls back (or refuses, with `required`) with the reason.
- **Keel's own git is the soft spot.** It runs outside the sandbox with the person's credentials, in a folder the builder has been editing. A repo that keeps its hooks in `.husky/` would run a builder-written `pre-commit` there. So Keel's git runs with hooks and fsmonitor off, and first checks that the worktree's `.git` file still points at this repo. The cost: a `pre-push` hook doesn't run either, which Git LFS relies on.

MCP servers are outside all of this: their tools do what the server does. `keel.tools` limits which of them a stage gets.

## 5. Prompt caching by design, and measured

Planning stages read a lot of the same code. Keel arranges every request so a provider's prompt cache can serve it:

- **Sessions chain.** Questions → spec → map → size → design each *fork* the previous stage's session, so files an earlier stage read are already in context. Builder round 2+ continues round 1 and gets only the review. The reviewer never joins a chain. Sessions are plain JSON in `.keel/sessions/`, so they survive restarts.
- **Stable prefixes.** Every stage uses the same system prompt, and shared material (PRD, answers, spec, map, sizing, design, conventions) always comes first, in a fixed order, with the stage's own instructions last.
- **Measured, not assumed.** Each request's new input, cache reads, cache writes and output are recorded and priced per model (`src/usage.ts`). `keel cost` shows them per step and `keel status` shows the cache-hit rate.

A session isn't reused across models (one provider can't continue another's history); the stage starts fresh with the full prompt instead.

## 6. Budgets

`maxCostUsd` (per feature), `maxTurnsPerStage`, `maxBuildTurns` and `maxReviewRounds` stop a run cleanly; `keel resume` carries on after the limit is raised. The cost is checked after every request, so a run goes over by at most one, and a stage that failed still counts. An answer that uses up the last of the budget is kept.

Some money is saved by looking first: the API key and base branch are checked before planning and the git identity before building, and the repo's own checks run on the untouched worktree before a build. If they already fail, no round could ever pass.

A model with no known price still runs, but Keel warns that the cost budget can't stop it.

## 7. From the Claude Agent SDK to Vercel's AI SDK

Keel 0.1–0.3 ran each stage as a Claude Agent SDK `query()`, which brought built-in file tools, a PreToolUse hook for the guard, MCP and session resume. Moving to the AI SDK (`ToolLoopAgent`) made Keel run on Claude, GPT and Gemini, and let a feature be planned on one model and built on another. The price was writing what the Agent SDK gave for free: the six tools, session storage, the MCP client wiring (`@ai-sdk/mcp`) and per-request cost accounting from token counts. Because the tools are now Keel's own, the guard runs inside each tool instead of in a hook, which is simpler to test without a model.

## 8. Measuring it: replay

`keel replay` takes the PRD of a feature that already shipped, checks out the commit before the work, plans it from scratch and scores the impact map against the real diff (file recall and precision, top-level-folder recall). With `--build` it also builds it. `bench/` turns this into a benchmark across models; see [bench/README.md](../bench/README.md).

Limits worth knowing: impact-map recall measures planning, not code quality; the benchmark PRDs were written after the fact from each commit (without naming files), so they're cleaner than real PRDs; and eight features is a small sample.

## 9. Testing without a model

`npm test` never calls a real model, and covers three levels:

- **Rules** that must not depend on a model: the shell parser and guard, the sandbox (against real `bwrap` or `sandbox-exec`), cost arithmetic, config, answer parsing.
- **The pipeline** with a fake language model but real worktrees, tools and checks: session chaining, budget stops, resuming at every awkward point, what counts as a pass, and what a hostile builder can't do.
- **End to end:** the real `keel` command takes `examples/prds/due-dates.md` to a PR. A local server speaks Anthropic's HTTP format and answers from a script (`demo/`), including a real bug for the reviewer to send back. The OpenAI and Gemini formats get the same tool loop.

What this can't show is how good a real model's plans and code are. That's what replay and the live workflow (`.github/workflows/live.yml`, with keys kept as repo secrets) are for.
