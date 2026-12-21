# quell ui: a local web page for what quell found

## Problem
quell's findings (patterns, errors, noise, traces) are only visible through the CLI. Browsing a big log set that way is slow.

## What we want
A new command, `quell ui`, that serves one local web page from the database that `quell watch` or `quell import` fills:
- Patterns: a count bar per pattern, its level and service, placeholders highlighted, and a NEW badge for patterns that first appeared after the logs began. Clicking one shows the breakdown of placeholder values and the latest raw lines.
- Errors, most recent first.
- Noise: totals cut and demoted, per service, and each finding.
- Trace: every line of one request across services in time order, with offsets. Any trace ID on the page opens its trace.
- Search over the kept raw lines, a service filter, and live refresh.
- The page is embedded in the binary: no build step and no JavaScript dependencies.
- It listens on 127.0.0.1:7777 only, and refuses requests whose Host header isn't localhost, so another site can't read the logs through DNS rebinding.
- Files or folders passed to `quell ui` are imported first.

## Acceptance criteria
- Tests cover the JSON endpoints and the Host check.
- The README lists the command.
