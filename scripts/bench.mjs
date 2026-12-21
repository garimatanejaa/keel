#!/usr/bin/env node
// Replay benchmark: plan every case in bench/cases.json on each model and score the impact map
// against the real change. Needs a built Keel (npm run build) and the API key of each provider.
//
//   node scripts/bench.mjs --models anthropic:claude-sonnet-5-5,openai:gpt-6.2-sol,google:gemini-3.5-flash
//   node scripts/bench.mjs --models anthropic:claude-sonnet-5-5 --cases quell-ui,quell-thread-ids
//
// Results: bench/results/<date>/results.json and results.md. Each replay stops at --max-cost USD.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const keelRoot = resolve(here, "..");
const cli = join(keelRoot, "dist", "cli.js");
const { values: opts } = parseArgs({
  options: {
    models: { type: "string" },
    cases: { type: "string", default: "all" },
    "max-cost": { type: "string", default: "4" },
    out: { type: "string" },
  },
});
if (!opts.models) throw new Error("Pass --models, e.g. --models anthropic:claude-sonnet-5-5,openai:gpt-6.2-sol");
if (!existsSync(cli)) throw new Error("Build Keel first: npm run build");

const models = opts.models.split(",").map((m) => m.trim()).filter(Boolean);
const { cases: all, about } = JSON.parse(readFileSync(join(keelRoot, "bench", "cases.json"), "utf8"));
const cases = opts.cases === "all" ? all : all.filter((c) => opts.cases.split(",").includes(c.name));
const date = new Date().toISOString().slice(0, 10);
const outDir = resolve(opts.out ?? join(keelRoot, "bench", "results", date));
mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "keel-bench-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** One clone per repo, with a Keel config whose budget caps each replay. */
const clones = new Map();
function cloneOf(repo) {
  if (clones.has(repo)) return clones.get(repo);
  const dir = join(work, repo.split("/").pop());
  run("git", ["clone", "-q", repo, dir]);
  run("node", [cli, "init"], dir);
  const cfg = JSON.parse(readFileSync(join(dir, "keel.config.json"), "utf8"));
  cfg.budgets = { ...cfg.budgets, maxCostUsd: Number(opts["max-cost"]) };
  writeFileSync(join(dir, "keel.config.json"), JSON.stringify(cfg, null, 2));
  clones.set(repo, dir);
  return dir;
}

const results = [];
for (const kase of cases) {
  const dir = cloneOf(kase.repo);
  const prd = join(keelRoot, "bench", "prds", `${kase.name}.md`);
  for (const model of models) {
    const name = `${kase.name}-${model.split(":")[0]}`;
    const started = Date.now();
    process.stdout.write(`${kase.name} on ${model} … `);
    let error;
    try {
      run("node", [cli, "replay", prd, "--before", `${kase.commit}^`, "--after", kase.commit, "--no-mcp", "--name", name, "--model", model], dir);
    } catch (e) {
      error = (e.stderr || e.message || String(e)).toString().trim().split("\n").slice(-3).join(" ");
    }
    const scoreFile = join(dir, ".keel", name, "score.json");
    const score = existsSync(scoreFile) ? JSON.parse(readFileSync(scoreFile, "utf8")) : null;
    const minutes = (Date.now() - started) / 60_000;
    results.push({ case: kase.name, language: kase.language, model, minutes: Number(minutes.toFixed(1)), error: score ? undefined : error ?? "no score", score });
    console.log(score ? `recall ${pct(score.files.recall)}, precision ${pct(score.files.precision)}, $${score.costUsd.toFixed(2)}` : `failed: ${error ?? "no score"}`);
  }
}

function pct(n) {
  return `${Math.round(n * 100)}%`;
}
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

const lines = [`# Keel replay benchmark, ${date}`, "", about, "", `Cases: ${cases.length}. Planning only (no build), no MCP. Budget per replay: $${opts["max-cost"]}.`, "", "## By model", "", "| Model | Scored | File recall | File precision | Folder recall | Cost per feature | Cache hit | Minutes |", "|---|---|---|---|---|---|---|---|"];
for (const model of models) {
  const ok = results.filter((r) => r.model === model && r.score);
  const s = ok.map((r) => r.score);
  lines.push(
    `| \`${model}\` | ${ok.length}/${cases.length} | ${pct(mean(s.map((x) => x.files.recall)))} | ${pct(mean(s.map((x) => x.files.precision)))} | ${pct(mean(s.map((x) => x.areas.recall)))} | $${mean(s.map((x) => x.costUsd)).toFixed(2)} | ${pct(mean(s.map((x) => x.usage?.cacheHitRate ?? 0)))} | ${mean(ok.map((r) => r.minutes)).toFixed(1)} |`,
  );
}
lines.push("", "## By case", "", "| Case | Model | Changed files | Predicted | Hit | Recall | Precision | Cost |", "|---|---|---|---|---|---|---|---|");
for (const r of results) {
  if (!r.score) {
    lines.push(`| ${r.case} | \`${r.model}\` | | | | failed | | |`);
    continue;
  }
  const f = r.score.files;
  lines.push(`| ${r.case} | \`${r.model}\` | ${f.actual} | ${f.predicted} | ${f.hit} | ${pct(f.recall)} | ${pct(f.precision)} | $${r.score.costUsd.toFixed(2)} |`);
}
writeFileSync(join(outDir, "results.json"), JSON.stringify({ date, models, cases: cases.map((c) => c.name), results }, null, 2));
writeFileSync(join(outDir, "results.md"), lines.join("\n") + "\n");
console.log(`\n${lines.join("\n")}\n\nWritten to ${outDir}`);
