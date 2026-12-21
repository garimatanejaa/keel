---
name: pr
description: Push a built Keel branch and open its pull request. Use only when the user runs /keel:pr.
disable-model-invocation: true
argument-hint: "[feature]"
allowed-tools: Bash(keel pr:*), Bash(keel status), Bash(command -v keel), Bash(gh auth status)
---

If `keel` isn't installed (`command -v keel` prints nothing), tell the user to run `npm i -g @garimatanejaa/keel` and stop.

This pushes a branch and opens a PR, so confirm first: run `keel status` and `gh auth status`, tell the user which branch will be pushed and as which GitHub account, and wait for a clear yes.
Then run `keel pr $ARGUMENTS` and give them the PR link it prints.
