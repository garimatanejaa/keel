#!/usr/bin/env bash
# Run Keel for real on examples/todo-cli: plan → approve → build, with no PR. Needs the model's API key.
#
#   scripts/live-run.sh anthropic:claude-sonnet-5-5 out/anthropic
#
# Leaves in OUT: the plan files, the review, the branch's diff, `keel status` and `keel cost`, and
# summary.json with the phase, cost and changed files. Fails if the feature doesn't reach "built",
# but still leaves everything it has.
set -euo pipefail
MODEL="$1"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
KEEL_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FEATURE=due-dates
export KEEL_LIVE_MAX_COST="${KEEL_LIVE_MAX_COST:-5}"
keel() { node "$KEEL_ROOT/dist/cli.js" "$@"; }

WORK="$(mktemp -d)"
cp -R "$KEEL_ROOT/examples/todo-cli/." "$WORK/"
mkdir -p "$WORK/docs" && cp "$KEEL_ROOT/examples/prds/$FEATURE.md" "$WORK/docs/"
cd "$WORK"
git init -q -b main
# Keel commits as whoever git says you are, and a CI runner has no one.
git config user.name keel-example
git config user.email keel@example.invalid
git add -A && git commit -qm "todo-cli"

keel init
node -e '
const fs = require("fs"), file = "keel.config.json", c = JSON.parse(fs.readFileSync(file, "utf8"));
c.budgets.maxCostUsd = Number(process.env.KEEL_LIVE_MAX_COST);
fs.writeFileSync(file, JSON.stringify(c, null, 2));'
git add -A && git commit -qm "keel init"

keel plan "docs/$FEATURE.md" --yes --no-mcp --model "$MODEL" &&
  keel approve plan &&
  keel build --model "$MODEL" ||
  echo "Keel stopped early (exit code $?). Keeping what there is."

keel status | tee "$OUT/status.txt"
keel cost | tee "$OUT/cost.txt"
rm -rf "$OUT/plan" && cp -R ".keel/$FEATURE" "$OUT/plan"
git diff "main...keel/$FEATURE" > "$OUT/diff.patch" 2>/dev/null || true
node -e '
const fs = require("fs"), { execFileSync } = require("child_process"), [dir, out, model] = process.argv.slice(1);
const s = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"));
const files = s.phase === "built" ? execFileSync("git", ["diff", "--name-only", "main..." + s.branch], { encoding: "utf8" }).split("\n").filter(Boolean) : [];
const summary = { model, phase: s.phase, costUsd: s.costUsd, reviewRounds: s.reviewRounds, usage: s.usage, files };
fs.writeFileSync(out + "/summary.json", JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
if (s.phase !== "built") { console.error("Keel did not reach built: " + s.phase); process.exit(1); }
' ".keel/$FEATURE" "$OUT" "$MODEL"
