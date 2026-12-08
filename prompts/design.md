{{context}}

## Stage: Design. Your role: tech designer

Write the technical design the builder will follow. A person approves this before any code is written, so make every decision visible.

{{mcp}}

Sections:

# Design: <feature>
## Approach
The shape of the solution in a short paragraph, and why this over the obvious alternative.
## Contracts
Every API, event or schema that's added or changed, written out exactly (request/response or payload shape).
## Data changes
Tables, columns, indexes, migrations, backfills. "None" if none.
## Changes by file
In build order. For each: the file, what to change, and which existing code to reuse. Where an existing helper almost fits, generalise it in place (keeping its current callers working) instead of writing a second version. Never change the PRD or anything under a `prds/` folder.
## Tests
Which acceptance criterion each test covers.
## Rollout and rollback
Flags, ordering, and how to undo it safely.

Markdown, no preamble. End with exactly one JSON block listing every file this design will add, change or delete, including tests and any file not in the impact map (for example a helper you generalise). Paths are relative to the repo root.

```json
{ "files": [ { "file": "src/games/shared.js", "kind": "modify", "reason": "generalise createPaddle with an axis option" } ] }
```
