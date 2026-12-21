// MCP servers, over a real stdio connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { connectMcp } from "../dist/mcp.js";

const fixture = fileURLToPath(new URL("mcp-server.fixture.mjs", import.meta.url));
const server = (extra = {}, args = []) => ({ command: process.execPath, args: [fixture, ...args], env: { MCP_USER: "${KEEL_TEST_USER}" }, ...extra });

test("a server's tools reach the stage under its name, with its env filled in", async () => {
  process.env.KEEL_TEST_USER = "ada";
  const mcp = await connectMcp({ code: server() }, tmpdir());
  try {
    assert.deepEqual(Object.keys(mcp.tools), ["mcp__code__search_code", "mcp__code__get_file", "mcp__code__delete_repo"]);
    const result = await mcp.tools.mcp__code__search_code.execute({ q: "main" }, { toolCallId: "1", messages: [] });
    assert.match(JSON.stringify(result), /search_code\(main\) as ada/);
  } finally {
    await mcp.close();
  }
});

test("keel.tools lets only the named tools through", async () => {
  process.env.KEEL_TEST_USER = "ada";
  const mcp = await connectMcp({ code: server({ keel: { useFor: [], tools: ["get_*", "search_code"] } }) }, tmpdir());
  await mcp.close();
  assert.deepEqual(Object.keys(mcp.tools), ["mcp__code__search_code", "mcp__code__get_file"]);
});

test("a server that's missing, misconfigured or never answers is skipped, and the others still work", async () => {
  process.env.KEEL_TEST_USER = "ada";
  const mcp = await connectMcp(
    { missing: { command: "/no/such/server" }, unset: server({ env: { A: "${KEEL_TEST_UNSET}" } }), hung: server({}, ["--hang"]), code: server() },
    tmpdir(),
    1500,
  );
  await mcp.close();
  assert.equal(Object.keys(mcp.tools).length, 3);
  assert.ok(Object.keys(mcp.tools).every((name) => name.startsWith("mcp__code__")));
});
