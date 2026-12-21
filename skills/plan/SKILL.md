---
name: plan
description: Plan a feature with Keel from a PRD, a Figma link or a screenshot (questions, spec, impact map, sizing, design). Use only when the user runs /keel:plan.
disable-model-invocation: true
argument-hint: "<PRD.md, Figma link or screenshot> [--name feature] [--no-mcp] [--model provider:model]"
allowed-tools: Bash(keel:*), Bash(command -v keel), Bash(tail:*), Bash(cat:*), Read
---

Plan the feature in `$ARGUMENTS` with the Keel CLI, in the current repo.

If `keel` isn't installed (`command -v keel` prints nothing), tell the user to run `npm i -g @garimatanejaa/keel` and stop.
If there is no `keel.config.json` here, run `keel init`, tell the user to check it (MCP servers, test and lint commands), and stop.

Put a Figma link in double quotes in every command. If Keel says it needs a Figma token, show the user its instructions and stop: they set `FIGMA_TOKEN` in their own shell and restart Claude Code. Never ask them to paste the token in the chat.

1. Run `keel plan $ARGUMENTS` **in the background** (planning takes several minutes). Its output also goes to `.keel/<feature>/run.log`; check that file every 30 seconds or so until it ends or shows a GATE.
2. If it stops with questions about the PRD, ask the user each question yourself, one at a time, with its "why". Then run
   `keel answer <feature> --text "1. … 2. …"` with their answers in their own words (again in the background, following run.log).
   If the first question asks them to check a PRD Keel wrote from a design, summarise `.keel/<feature>/prd.md` for them first, above all what it assumed and what it lists as not in the design.
   If they want Keel to decide, use `keel answer <feature> --assume`.
3. When it reaches the plan gate, read `.keel/<feature>/impact-map.md` and `design.md` and give the user a short summary:
   which files change, any migrations or contract changes, the size, and anything that looks wrong or missing.
   If it stopped early or failed instead, repeat what Keel said to do next and stop.
4. Tell them to review and edit the files in `.keel/<feature>/`, then run `/keel:approve`. Don't approve for them.
