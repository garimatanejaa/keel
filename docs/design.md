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

One agent with a long prompt ("first ask questions, then plan, then build…") can skip steps, merge them or loop. Keel runs each stage as its own tool loop (`src/agent.ts`) and puts the order, the plan gate and the budgets in plain TypeScript (`src/pipeline.ts`). That gives:

- **A real gate.** Nothing in the repo changes before `keel approve plan`. It's an `if`, not an instruction the model might ignore.
- **Resumability.** Each stage writes its output to `.keel/<feature>/` and updates `state.json`, so a crash, a budget stop or a closed laptop resumes at the stage that didn't finish (`keel resume`).
- **Least privilege per stage.** Planning stages and the reviewer get only Read, Grep and Glob. Only the builder gets Edit, Write and Bash.

The cost is less flexibility: a stage can't decide to skip ahead. For PRD-sized work that's the point.

## 2. The person edits the plan, and the plan wins

The plan is plain markdown (`spec.md`, `impact-map.md`, `sizing.md`, `design.md`). At the gate Keel hashes the files to notice which ones the person changed, and the builder and reviewer are told that `design.md` is the final word wherever it disagrees with the spec or the map. When the design plans changes the map didn't list, Keel adds those files to the impact map itself, so the map always describes what will be built and replay scores stay fair.

## 3. A builder and a separate reviewer

The reviewer never continues the builder's session. It starts fresh, sees only the plan, the conventions, the diff and the lint/test results, and returns a JSON verdict with issues by severity. A reviewer that has read the builder's reasoning tends to agree with it. Keel commits only when the verdict is `pass` **and** the checks are green, and stops after `maxReviewRounds`.

Agents never commit, push, merge or call GitHub. Keel does the git work itself, and only `keel pr` pushes.

## 4. Keel's own tools, and a security model in layers

Since the move to Vercel's AI SDK (section 7), Read, Grep, Glob, Edit, Write and Bash are Keel's own code (`src/tools.ts`), so the rules travel with the tools and no provider can get around them.

| Layer | What it does | What it isn't |
|---|---|---|
| Path rules | Every file tool resolves paths (following symlinks) and refuses anything outside the checkout or worktree, and any edit to the PRD | — |
| Command check | Parses the builder's shell commands into simple commands (through `&&`, pipes, `$(…)`, backticks and `bash -c`), finds the real program behind `env`, `timeout` and friends, and blocks git push/commit/merge/history rewrites, `gh`, `sudo`, `eval`, and `cd`, `rm`, `cp` or redirects that leave the worktree | A security boundary. It's a guardrail that explains itself to the agent; a shell can always say things another way |
| No credentials | The builder's commands, and the lint/test checks after them, run with API keys, tokens and agent sockets stripped from the environment, and with git and gh unable to prompt | — |
| OS sandbox | Where available (`sandbox-exec` on macOS, bubblewrap on Linux), commands run with the filesystem read-only except the worktree, temp folders and package caches. `build.sandbox: required` refuses to build without one; `build.network: false` cuts the network | Available on Windows, or on Linux without bubblewrap (Keel warns) |

The lint and test checks are included because the builder can change what `npm test` runs.

## 5. Prompt caching by design, and measured

Planning stages read a lot of the same code. Keel arranges every request so a provider's prompt cache can serve it:

- **Sessions chain.** Questions → spec → map → size → design each *fork* the previous stage's session, so files an earlier stage read are already in context. Builder round 2+ continues round 1 and gets only the review. The reviewer never joins a chain. Sessions are plain JSON in `.keel/sessions/`, so they survive restarts.
- **Stable prefixes.** Every stage uses the same system prompt, and shared material (PRD, answers, spec, map, sizing, design, conventions) always comes first, in a fixed order, with the stage's own instructions last.
- **Measured, not assumed.** Each request's new input, cache reads, cache writes and output are recorded and priced per model (`src/usage.ts`). `keel cost` shows them per step and `keel status` shows the cache-hit rate.

A session isn't reused across models (one provider can't continue another's history); the stage starts fresh with the full prompt instead.

## 6. Budgets

`maxCostUsd` (per feature), `maxTurnsPerStage`, `maxBuildTurns` and `maxReviewRounds` stop a run cleanly; `keel resume` carries on after the limit is raised. A model with no known price still runs, but Keel warns that the cost budget can't stop it.

## 7. From the Claude Agent SDK to Vercel's AI SDK

Keel 0.1–0.3 ran each stage as a Claude Agent SDK `query()`, which brought built-in file tools, a PreToolUse hook for the guard, MCP and session resume. Moving to the AI SDK (`ToolLoopAgent`) made Keel run on Claude, GPT and Gemini, and let a feature be planned on one model and built on another. The price was writing what the Agent SDK gave for free: the six tools, session storage, the MCP client wiring (`@ai-sdk/mcp`) and per-request cost accounting from token counts. Because the tools are now Keel's own, the guard runs inside each tool instead of in a hook, which is simpler to test without a model.

## 8. Measuring it: replay

`keel replay` takes the PRD of a feature that already shipped, checks out the commit before the work, plans it from scratch and scores the impact map against the real diff (file recall and precision, top-level-folder recall). With `--build` it also builds it. `bench/` turns this into a benchmark across models; see [bench/README.md](../bench/README.md).

Limits worth knowing: impact-map recall measures planning, not code quality; the benchmark PRDs were written after the fact from each commit (without naming files), so they're cleaner than real PRDs; and eight features is a small sample.

## 9. Testing without a model

`npm test` never calls a model. A fake language model answers each stage with what Keel expects, so the tests cover the parts that must not depend on a model: the guard and the sandbox, session chaining and fallbacks, cost arithmetic, budget stops, the plan gate, and a real builder ⇄ reviewer round that edits files in a worktree. Live runs with real keys are a separate GitHub Actions workflow (`.github/workflows/live.yml`) with the keys kept as repo secrets.
