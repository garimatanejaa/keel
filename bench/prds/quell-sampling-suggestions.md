# Suggest sampling for high-volume lines that carry IDs

## Problem
quell's noise analysis suggests demoting very frequent log lines to DEBUG. For lines that record something per event, such as an order ID or an amount, that loses the examples people need when debugging.

## What we want
- A high-volume pattern whose placeholders carry per-event values (IDs, amounts) gets a new suggestion: "log 1 in N", with N chosen to bring it to about 1% of its service's lines, instead of DEBUG.
- `quell fix` lists these sampling suggestions for review, with a code snippet in the file's language, rather than changing code itself.
- A pattern that contains any WARN, ERROR or FATAL line is never flagged as noise: a 502 grouped with many 201s should keep the whole pattern visible.
- The README describes the new suggestion.

## Acceptance criteria
- Tests cover choosing N, the WARN/ERROR exclusion, and the fix listing.
