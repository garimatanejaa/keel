---
name: approve
description: Approve a Keel plan so it can be built. Use only when the user runs /keel:approve.
disable-model-invocation: true
argument-hint: "[feature]"
allowed-tools: Bash(keel approve:*), Bash(command -v keel)
---

If `keel` isn't installed (`command -v keel` prints nothing), tell the user to run `npm i -g @garimatanejaa/keel` and stop.

Run `keel approve plan $ARGUMENTS` and repeat its output to the user in a sentence or two.
If it lists plan files the user edited, mention that the builder will treat `design.md` as the final word.
Then tell them `/keel:build` starts the build. Don't start it yourself.
