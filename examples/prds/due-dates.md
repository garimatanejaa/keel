# Due dates for todos

## Problem
People use todo-cli for things with deadlines, but a todo has no date, so nothing tells them what's late.

## What we want
- `todo add <text> --due <date>` sets a due date. Dates are `YYYY-MM-DD`, or the words `today` and `tomorrow`.
- `todo due <id> <date>` sets or changes the due date of an existing todo; `todo due <id> none` clears it.
- `todo list` shows the due date after the title, and marks todos that are past due with `(overdue)`.
- A new command, `todo overdue`, lists only open todos whose due date has passed, oldest first.
- An invalid date is refused with a clear message, and nothing is saved.
- Todos saved before this change (with no due date) keep working.

## Acceptance criteria
- Tests cover parsing dates (including `today`, `tomorrow` and invalid input), the overdue rule, sorting, and old saves.
- `npm test` passes.
