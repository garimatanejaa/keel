# Changelog

## 0.5.0

**Starts from a design too.** `keel plan "<Figma link>"` or `keel plan screenshot.png` writes the PRD from the design, asks you to check it, and goes on as usual. Every stage sees the screens, so the builder builds to them and the reviewer checks against them. A Figma link needs a read-only token in `FIGMA_TOKEN`; no desktop app or connector. This is new, and tested so far against a stand-in for Figma's API: if a design doesn't come through well, please [open an issue](https://github.com/garimatanejaa/keel/issues).

## 0.4.0

**Runs on Claude, GPT and Gemini.** Keel moved from the Claude Agent SDK to Vercel's AI SDK. Pick a model with `--model`, `KEEL_MODEL` or `keel.config.json`. Needs Node 22+.

**Contains the builder**
- Commands run in an OS sandbox (`sandbox-exec` on macOS, bubblewrap on Linux): writes stay in the worktree, and credential files such as `~/.ssh` and `~/.aws` can't be read. Keel checks that the sandbox really works here, not only that it's installed.
- API keys, tokens and credential helpers never reach the builder's commands.
- A small shell parser checks each command first. It understands quotes, here-documents, loops and substitutions, so `for …; do git push; done` is blocked and `grep 'git push'` isn't.
- Keel's own git runs with hooks off, so a hook the builder wrote can't run with your credentials.

**Spends only what you allow**
- The cost budget stops a stage partway, not only between stages, and counts stages that failed.
- A build first runs your setup, lint and test commands on the untouched code, and stops if they already fail.
- A missing API key, base branch or git identity is caught up front, not after a stage has been paid for.

**Picks up where it stopped**
- Interrupted stages carry on in their own session. A stop between builder and reviewer goes on with the review.
- Out of review rounds? Fix the worktree by hand and run `keel build`: it's reviewed as it is.
- Answers to Keel's questions are saved before anything else runs. Stopped replays are scored when resumed.

**Also**
- `npm run demo`: the whole flow with a scripted model, no API key needed.
- `keel clean` removes a finished feature's worktree.
- The PR text carries the acceptance criteria, review result and design.
- `keel.config.json` takes comments and `${VAR}`, rejects misspelt settings, and gains `repo.setupCommand`, `build.*` and per-server `keel.tools`.
- `keel init` works out setup, test and lint commands and the default branch.
- `keel build` exits with 2 when it stops before the work is done.
- When a model request fails and is tried again, Keel says so, instead of going quiet for up to a minute.

## 0.3.1

- Files the design adds are merged into the impact map.

## 0.3.0

- Prompt caching: stages share a session, prompts keep a stable prefix, and `keel cost` shows cache use per step.

## 0.2.0

- Claude Code plugin, npm releases, update notice, PRD guard and cost tracking.

## 0.1.0

- First version: PRD to reviewed PR.
