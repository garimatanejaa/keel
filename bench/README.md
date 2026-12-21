# Replay benchmark

Eight features that already shipped in three public repos, replayed with Keel on each model:

| Case | Repo | Language | What shipped |
|---|---|---|---|
| quell-s3-bounded-memory | [quell](https://github.com/garimatanejaa/quell) | Go | S3 reads hold at most `workers` objects in memory |
| quell-s3-date-hour-paths | quell | Go | `{date}`/`{hour}` placeholders in S3 paths |
| quell-ui | quell | Go | `quell ui`, a local web page over the log database |
| quell-fix-check | quell | Go | `quell fix --check` keeps only changes that pass |
| quell-sampling-suggestions | quell | Go | "log 1 in N" suggestions for high-volume ID lines |
| quell-thread-ids | quell | Go | strip thread IDs before grouping log lines |
| owlery-refresh-interval-and-cost | [owlery](https://github.com/garimatanejaa/owlery) | JavaScript | `owlery every` and `owlery cost` |
| pocket-box-bricks-and-themes | [pocket-box](https://github.com/garimatanejaa/pocket-box) | JavaScript | slower Bricks, colour themes |

For each case Keel checks out the commit before the change, plans the feature from the PRD in `prds/` with no MCP, and its impact map is scored against the files the real commit changed:

- **File recall:** how many of the files that really changed Keel predicted.
- **File precision:** how many of the files Keel predicted really changed.
- **Folder recall:** the same at the level of top-level folders.

The PRDs were written afterwards from each commit's description and behaviour, without naming any file, so they're tidier than most real PRDs. Eight features is a small sample. Treat the numbers as a regression check and a rough comparison, not a leaderboard.

## Run it

```bash
npm run build
node scripts/bench.mjs --models anthropic:claude-sonnet-5-5,openai:gpt-6.2-sol,google:gemini-3.5-flash
```

It needs each provider's API key, clones the three repos into a temp folder, caps every replay at `--max-cost` USD (default 4), and writes `bench/results/<date>/results.md` and `results.json`. The `live` workflow runs the same thing on GitHub Actions with the keys stored as repo secrets (Actions tab → live → Run workflow → `bench`).

## Results

Not run with real models yet.
