# Choose how often owlery refreshes, and show what it costs (0.2.0)

## Problem
owlery looks for news every 30 minutes while Claude Code or Codex is open, and each refresh sends new stories to Claude. Users can't change that, and they can't see what it costs them.

## What we want
- The default refresh interval becomes 2 hours.
- `owlery every 1h` (or `45m`, up to 12 hours) sets the interval; `owlery every` alone prints the current one and how to change it. The choice is saved.
- owlery records what Claude reports each request cost, per day, keeping the last 30 days.
- `owlery cost` shows today, the average per day and the total.
- Help text, README (including a "What it costs" section) and the design doc describe both.
- Bump the version to 0.2.0.

## Acceptance criteria
- Tests cover parsing intervals, the 12-hour cap, recording cost and the report.
