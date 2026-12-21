// keel.config.json and `keel init`: what's accepted, what's refused, and what's worked out from the repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandEnv, loadConfig, mcpHints, mcpServersFor, withoutComments } from "../dist/config.js";
import { detectCommands } from "../dist/detect.js";
import { anthropicBaseUrl } from "../dist/models.js";

const folder = (files) => {
  const dir = mkdtempSync(join(tmpdir(), "keel-config-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
};
const load = (config) => loadConfig(folder({ "keel.config.json": config }));

test("config: comments and trailing commas are fine, and strings that look like comments are left alone", () => {
  const config = load(`{
    // where to work
    "repo": { "path": ".", "testCommand": "npm test" }, /* and
    how */
    "mcpServers": { "docs": { "url": "https://docs.example.com/mcp", }, },
  }`);
  assert.equal(config.mcpServers.docs.url, "https://docs.example.com/mcp");
  assert.equal(config.budgets.maxCostUsd, 15);
  assert.equal(JSON.parse(withoutComments('{"a":"x // y, }"} // z')).a, "x // y, }");
});

test("config: a misspelt setting is an error, not a silent default", () => {
  assert.throws(() => load({ budgets: { maxCostUSD: 1 } }), /budgets: Unrecognized key: "maxCostUSD"/);
  assert.throws(() => load({ mcpServers: { jira: { url: "https://x", keel: { stages: ["planning"] } } } }), /mcpServers\.jira\.keel\.stages\.0/);
  assert.throws(() => load("{ nope"), /keel\.config\.json isn't valid JSON/);
  assert.throws(() => load({ model: "llama" }), /<provider>:<model>/);
});

test("mcp servers: ${VAR} comes from the environment, so tokens stay out of the file", () => {
  const env = { TOKEN: "t0k", EMPTY: "" };
  const server = { url: "https://${HOST:-mcp.example.com}/x", headers: { Authorization: "Bearer ${TOKEN}" }, args: ["${EMPTY:-none}"] };
  assert.deepEqual(expandEnv(server, env), { url: "https://mcp.example.com/x", headers: { Authorization: "Bearer t0k" }, args: ["none"] });
  assert.throws(() => expandEnv("${MISSING}", env), /environment variable MISSING isn't set/);
});

test("mcp servers: each stage sees only the servers meant for it", () => {
  const config = load({ mcpServers: { code: { command: "x", keel: { useFor: ["code search"] } }, jira: { url: "https://x", keel: { stages: ["understand"] } } } });
  assert.deepEqual(Object.keys(mcpServersFor(config, "understand")), ["code", "jira"]);
  assert.deepEqual(Object.keys(mcpServersFor(config, "build")), ["code"]);
  assert.deepEqual(mcpServersFor(config, "build", { noMcp: true }), {});
  assert.match(mcpHints(config, "build"), /`code`: prefer it for code search/);
});

test("ANTHROPIC_BASE_URL works with or without the version, as Claude Code writes it", () => {
  assert.equal(anthropicBaseUrl("https://gateway.example.com"), "https://gateway.example.com/v1");
  assert.equal(anthropicBaseUrl("https://gateway.example.com/anthropic/"), "https://gateway.example.com/anthropic/v1");
  assert.equal(anthropicBaseUrl("https://gateway.example.com/v1"), "https://gateway.example.com/v1");
  assert.equal(anthropicBaseUrl(""), undefined);
});

test("init: commands come from the repo's own files", () => {
  const detect = (files) => detectCommands(folder(files));
  const scripts = { test: "vitest run", lint: "eslint ." };
  assert.deepEqual(detect({ "package.json": { scripts, devDependencies: { vitest: "3" } }, "package-lock.json": "{}" }), {
    setupCommand: "npm ci", testCommand: "npm test", lintCommand: "npm run lint",
  });
  assert.deepEqual(detect({ "package.json": { scripts, dependencies: { a: "1" } }, "pnpm-lock.yaml": "" }), {
    setupCommand: "pnpm install --frozen-lockfile", testCommand: "pnpm test", lintCommand: "pnpm run lint",
  });
  assert.deepEqual(detect({ "package.json": { scripts: { test: 'echo "Error: no test specified" && exit 1' } } }), {}, "npm init's placeholder always fails");
  assert.equal(detect({ "go.mod": "module x" }).testCommand, "go test ./...");
  assert.equal(detect({ "pyproject.toml": "[tool.pytest.ini_options]" }).testCommand, "python3 -m pytest");
  assert.deepEqual(detect({ "README.md": "" }), {});
});
