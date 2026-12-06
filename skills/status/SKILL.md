---
name: status
description: Show every Keel feature, its stage and what it has cost. Use only when the user runs /keel:status.
disable-model-invocation: true
allowed-tools: Bash(keel status), Bash(command -v keel)
---

If `keel` isn't installed (`command -v keel` prints nothing), tell the user to run `npm i -g @garimatanejaa/keel` and stop.

Run `keel status` and show the result as a short list: feature, stage, cost, and the PR link or branch if there is one. Mention the total cost.
