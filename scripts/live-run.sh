#!/usr/bin/env bash
# Run Keel for real on examples/todo-cli: plan → approve → build, with no PR. Needs the model's API key.
#
#   scripts/live-run.sh anthropic:claude-sonnet-5-5 out/anthropic
#
# Leaves in OUT: the plan files, the review, the branch's diff, `keel status` and `keel cost`, and
# summary.json with the phase, cost and changed files. Fails if the feature doesn't reach "built".
set -euo pipefail
MODEL="$1"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
KEEL_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEEL="node $KEEL_ROOT/dist/cli.js"
MAX_COST="${KEEL_LIVE_MAX_COST:-5}"

WORK="$(mktemp -d)"
cp -R "$KEEL_ROOT/examples/todo-cli/." "$WORK/"
mkdir -p "$WORK/docs" && cp "$KEEL_ROOT/examples/prds/due-dates.md" "$WORK/docs/due-dates.md"
cd "$WORK"
git init -q -b main
git -c user.name=keel-example -c user.email=keel@example.invalid add -A
git -c user.name=keel-example -c user.email=keel@example.invalid commit -qm "todo-cli"

$KEEL init
node -e '
const fs = require("fs"); const c = JSON.parse(fs.readFileSync("keel.config.json", "utf8"));
c.budgets = { ...c.budgets, maxCostUsd: Number(process.argv[1]) };
fs.writeFileSync("keel.config.json", JSON.stringify(c, null, 2));' "$MAX_COST"
git -c user.name=keel-example -c user.email=keel@example.invalid add -A
git -c user.name=keel-example -c user.email=keel@example.invalid commit -qm "keel init"

$KEEL plan docs/due-dates.md --yes --no-mcp --model "$MODEL"
$KEEL approve plan
$KEEL build --model "$MODEL"
$KEEL status | tee "$OUT/status.txt"
$KEEL cost | tee "$OUT/cost.txt"

FEATURE="$(ls .keel | grep -v -e '^sessions$' -e '^worktrees$' -e '^prompts$' | head -1)"
cp -R ".keel/$FEATURE" "$OUT/plan"
git -C ".keel/worktrees/$FEATURE" diff main..HEAD > "$OUT/diff.patch" || true
node -e '
const fs = require("fs"); const [dir, out, model] = process.argv.slice(1);
const s = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"));
const files = require("child_process").execFileSync("git", ["-C", ".keel/worktrees/" + s.slug, "diff", "--name-only", "main..HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean);
const summary = { model, phase: s.phase, costUsd: s.costUsd, reviewRounds: s.reviewRounds, usage: s.usage, files };
fs.writeFileSync(out + "/summary.json", JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
if (s.phase !== "built") { console.error("Keel did not reach built: " + s.phase); process.exit(1); }
' ".keel/$FEATURE" "$OUT" "$MODEL"
