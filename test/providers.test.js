// The same tool loop on each provider's own API: Anthropic Messages, OpenAI Responses and Gemini.
// Local servers answer in each API's format, so this covers what Keel sends and how it reads the reply,
// without a key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { runStage } from "../dist/agent.js";
import { setLogFile } from "../dist/log.js";
import { setup } from "./support.js";

const PROVIDERS = {
  anthropic: {
    env: { ANTHROPIC_API_KEY: "k-anthropic" },
    baseUrl: ["ANTHROPIC_BASE_URL", ""],
    path: "/v1/messages",
    key: (headers) => headers["x-api-key"],
    call: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "hello.txt" } }], stop_reason: "tool_use" },
    answer: { content: [{ type: "text", text: "it says hi" }], stop_reason: "end_turn" },
    wrap: (part) => ({ id: "m", type: "message", role: "assistant", model: "m", stop_sequence: null, usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 5 }, ...part }),
    toolNames: (body) => body.tools.map((t) => t.name),
    pictures: (body) => body.messages.flatMap((m) => m.content).filter((p) => p.type === "image").map((p) => [p.source.media_type, p.source.data]),
  },
  openai: {
    env: { OPENAI_API_KEY: "k-openai" },
    baseUrl: ["OPENAI_BASE_URL", "/v1"],
    path: "/v1/responses",
    key: (headers) => headers.authorization?.replace("Bearer ", ""),
    call: { output: [{ type: "function_call", id: "fc_1", call_id: "c1", name: "Read", arguments: '{"file_path":"hello.txt"}', status: "completed" }] },
    answer: { output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "it says hi", annotations: [] }] }] },
    wrap: (part) => ({ id: "resp_1", object: "response", created_at: 1, status: "completed", model: "m", error: null, incomplete_details: null, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 90 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 105 }, ...part }),
    toolNames: (body) => body.tools.map((t) => t.name),
    pictures: (body) => body.input.flatMap((m) => m.content ?? []).filter((p) => p.type === "input_image").map((p) => p.image_url.match(/^data:(.*);base64,(.*)$/).slice(1)),
  },
  google: {
    env: { GOOGLE_GENERATIVE_AI_API_KEY: "k-google" },
    baseUrl: ["GOOGLE_GENERATIVE_AI_BASE_URL", "/v1beta"],
    path: "/v1beta/models/m:generateContent",
    key: (headers) => headers["x-goog-api-key"],
    call: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "Read", args: { file_path: "hello.txt" } } }] }, finishReason: "STOP" }] },
    answer: { candidates: [{ content: { role: "model", parts: [{ text: "it says hi" }] }, finishReason: "STOP" }] },
    wrap: (part) => ({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 90, candidatesTokenCount: 5, totalTokenCount: 105 }, ...part }),
    toolNames: (body) => body.tools.flatMap((t) => t.functionDeclarations ?? []).map((t) => t.name),
    pictures: (body) => body.contents.flatMap((m) => m.parts).filter((p) => p.inlineData).map((p) => [p.inlineData.mimeType, p.inlineData.data]),
  },
};

/**
 * Run one stage against a local server in the provider's format. `respond(n)` answers the nth request
 * with { status, headers, body }. `check` gets the stage's result, the requests, and what was logged.
 */
async function stageOn(name, respond, check) {
  const api = PROVIDERS[name];
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({ path: req.url, key: api.key(req.headers), body: JSON.parse(Buffer.concat(chunks).toString()) });
    const { status = 200, headers, body } = respond(seen.length);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const [urlName, suffix] = api.baseUrl;
  const saved = { ...process.env };
  Object.assign(process.env, api.env, { [urlName]: `http://127.0.0.1:${server.address().port}${suffix}` });
  const { root, config } = setup();
  const runLog = join(root, "run.log");
  setLogFile(runLog);
  try {
    writeFileSync(join(root, "hello.txt"), "hi there\n");
    config.model = `${name}:m`;
    config.pricing = { [config.model]: { input: 1, output: 10, cacheRead: 0.1 } };
    const result = await runStage({ stage: "map", config, system: "sys", opening: [{ type: "file", mediaType: "image/png", data: "iVBORw0KGgo=" }], prompt: "What does hello.txt say?", cwd: root, access: "read" });
    check(result, seen, existsSync(runLog) ? readFileSync(runLog, "utf8").trim().split("\n") : []);
  } finally {
    setLogFile(null);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    server.close();
  }
}

for (const [name, api] of Object.entries(PROVIDERS)) {
  test(`${name}: tools and pictures go out, a tool call runs, and usage is priced with cache reads apart`, async () => {
    await stageOn(name, (n) => ({ body: api.wrap(n === 1 ? api.call : api.answer) }), (result, seen) => {
      assert.deepEqual([result.ok, result.text, result.turns], [true, "it says hi", 2]);
      assert.deepEqual(seen.map((s) => s.path), [api.path, api.path]);
      assert.equal(seen[0].key, Object.values(api.env)[0]);
      assert.deepEqual(api.toolNames(seen[0].body).sort(), ["Glob", "Grep", "Read"]);
      for (const { body } of seen) assert.deepEqual(api.pictures(body), [["image/png", "iVBORw0KGgo="]]);
      assert.match(JSON.stringify(seen[1].body), /hi there/, "the tool's result went back");
      assert.deepEqual({ ...result.usage, costUsd: 0 }, { costUsd: 0, input: 20, output: 10, cacheRead: 180, cacheWrite: 0 });
      assert.ok(Math.abs(result.usage.costUsd - (20 * 1 + 10 * 10 + 180 * 0.1) / 1e6) < 1e-9);
      if (name === "anthropic") {
        assert.deepEqual(seen[0].body.cache_control, { type: "ephemeral" }, "Anthropic caches only when asked");
        assert.ok(seen[0].body.max_tokens >= 32_000, "an unknown model isn't held to the SDK's 4,096");
      }
    });
  });
}

const { wrap, call, answer } = PROVIDERS.anthropic;
const failure = (status, type, message) => ({
  status,
  headers: { "retry-after-ms": "1" }, // the SDK does as it's told, which keeps these tests fast
  body: { type: "error", error: { type, message } },
});
const busy = failure(429, "rate_limit_error", "Too many requests");
const retryLines = (logged) => logged.filter((line) => line.includes("trying again")).map((line) => line.replace(/^\S+ /, ""));

test("retries: each failed attempt that will be tried again is a line in the log, counted per request", async () => {
  // Two failures, a tool call, one more failure, then the answer.
  const script = [busy, busy, { body: wrap(call) }, busy, { body: wrap(answer) }];
  await stageOn("anthropic", (n) => script[n - 1], (result, seen, logged) => {
    assert.deepEqual([result.ok, result.turns, seen.length], [true, 2, 5]);
    assert.deepEqual(retryLines(logged), [1, 2, 1].map((n) => `! The model request failed (Too many requests), attempt ${n} of 6; trying again.`));
  });
});

test("retries: an error that trying again can't fix stops at once, without a line", async () => {
  await stageOn("anthropic", () => failure(401, "authentication_error", "invalid x-api-key"), (result, seen, logged) => {
    assert.deepEqual([result.stopped, result.error, seen.length], ["error", "invalid x-api-key", 1]);
    assert.deepEqual(retryLines(logged), []);
  });
});

test("retries: the last attempt gets no line, only the stage's own error", async () => {
  await stageOn("anthropic", () => busy, (result, seen, logged) => {
    assert.equal(seen.length, 6);
    assert.equal(retryLines(logged).length, 5);
    assert.match(result.error, /after 6 attempts.*Too many requests/);
  });
});
