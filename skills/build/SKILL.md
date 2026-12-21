---
name: build
description: Build an approved Keel plan with the builder and reviewer agents. Use only when the user runs /keel:build.
disable-model-invocation: true
argument-hint: "[feature] [--model provider:model]"
allowed-tools: Bash(keel build:*), Bash(keel status), Bash(command -v keel), Bash(tail:*), Bash(cat:*), Read
---

If `keel` isn't installed (`command -v keel` prints nothing), tell the user to run `npm i -g @garimatanejaa/keel` and stop.

1. Run `keel build $ARGUMENTS` **in the background**: a build can take a long time. Follow `.keel/<feature>/run.log` every minute or so and give the user a one-line update when a round finishes.
2. When it ends, read the latest `.keel/<feature>/review-<n>.json` and report: pass or not, rounds, cost so far, and any issues left.
3. If it passed, tell the user the branch name and that they can look at it in `.keel/worktrees/<feature>`, then run `/keel:pr`.
   Don't push or open the PR yourself.
4. If it stopped early (exit code 2: out of rounds or over budget) or failed, repeat what Keel said to do next, list what's blocking, and stop.
   Don't fix the worktree or raise a budget in `keel.config.json` unless the user asks. After either, `/keel:build` carries on from where it stopped.
