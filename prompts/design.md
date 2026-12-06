Write the technical design the builder will follow. A person approves this before any code is written, so make every decision visible.

{{mcp}}

<spec>
{{spec}}
</spec>

<impact-map>
{{impact}}
</impact-map>

<sizing>
{{sizing}}
</sizing>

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

Markdown only, no preamble.
