# S3 paths with date and hour folders

## Problem
Many teams lay out log buckets by date and hour, for example `logs/2026-12-09/00/booking-service/`. Today quell has to list the whole bucket prefix to find the objects it needs, which is slow and expensive on big buckets.

## What we want
- Users can write an S3 path with placeholders: `s3://bucket/logs/{date}/{hour}/booking-service/`. `{yyyy}`, `{mm}` and `{dd}` also work.
- With `--since`, quell lists only the day or hour folders from `--since` up to now, in UTC, instead of the whole bucket.
- A templated path without `--since` is an error that asks for `--since`.
- The README documents the placeholders.

## Acceptance criteria
- Tests cover expanding a templated path into the right folder list for a time range, across midnight.
- The fake S3 used in tests can serve these folder layouts.
