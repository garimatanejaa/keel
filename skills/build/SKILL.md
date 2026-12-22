---
name: build
description: Build an approved Keel plan with the builder and reviewer agents. Use only when the user runs /keel:build.
disable-model-invocation: true
argument-hint: [feature]
allowed-tools: Bash(keel build:*), Bash(keel status), Bash(command -v keel), Bash(tail:*), Bash(cat:*), Read
---

If `keel` isn't installed (`command -v keel` prints nothing), tell the user to run `npm i -g @garimatanejaa/keel` and stop.

1. Run `keel build $ARGUMENTS` **in the background**: a build can take a long time. Follow `.keel/<feature>/run.log` every minute or so and give the user a one-line update when a round finishes.
   If it stops because the test or lint commands aren't approved, show the user those commands and ask them to run
   `keel allow-checks` in their own terminal. Don't approve for them or set `KEEL_ALLOW_CHECKS`.
2. When it ends, read the latest `.keel/<feature>/review-<n>.json` and report: pass or not, rounds, cost so far, and any issues left.
3. If it passed, tell the user the branch name and that they can look at it in `.keel/worktrees/<feature>`, then run `/keel:pr`.
   Don't push or open the PR yourself. If it didn't pass, say what's blocking and stop.
