# quell fix --check: keep only changes that still build

## Problem
`quell fix` turns noise findings into code changes and can put them on a branch or open a PR. Sometimes a change breaks the build or the tests, and the whole branch is then useless.

## What we want
- `quell fix --branch` and `quell fix --pr` take `--check "<command>"`.
- The check must pass on the untouched code first; if it doesn't, quell stops.
- Then all changes are applied and checked together. If that fails, each change is tried on its own, and the ones that break the check are dropped.
- Dropped changes are listed in the PR description.
- If no change survives, the branch is removed.

## Acceptance criteria
- Tests cover: all pass, one change breaks the check and is dropped, none survive.
