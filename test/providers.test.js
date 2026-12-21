// The same tool loop on each provider's own API: Anthropic Messages, OpenAI Responses and Gemini.
// Local servers answer in each API's format, so this covers what Keel sends and how it reads the reply,
// without a key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { runStage } from "../dist/agent.js";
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
  },
};

for (const [name, api] of Object.entries(PROVIDERS)) {
  test(`${name}: tools go out, a tool call runs, and usage is priced with cache reads apart`, async () => {
    const seen = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seen.push({ path: req.url, key: api.key(req.headers), body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(api.wrap(seen.length === 1 ? api.call : api.answer)));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const [urlName, suffix] = api.baseUrl;
    const saved = { ...process.env };
    Object.assign(process.env, api.env, { [urlName]: `http://127.0.0.1:${server.address().port}${suffix}` });
    try {
      const { root, config } = setup();
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${root}/hello.txt`, "hi there\n");
      config.model = `${name}:m`;
      config.pricing = { [config.model]: { input: 1, output: 10, cacheRead: 0.1 } };
      const result = await runStage({ stage: "map", config, system: "sys", prompt: "What does hello.txt say?", cwd: root, access: "read" });

      assert.deepEqual([result.ok, result.text, result.turns], [true, "it says hi", 2]);
      assert.deepEqual(seen.map((s) => s.path), [api.path, api.path]);
      assert.equal(seen[0].key, Object.values(api.env)[0]);
      assert.deepEqual(api.toolNames(seen[0].body).sort(), ["Glob", "Grep", "Read"]);
      assert.match(JSON.stringify(seen[1].body), /hi there/, "the tool's result went back");
      assert.deepEqual({ ...result.usage, costUsd: 0 }, { costUsd: 0, input: 20, output: 10, cacheRead: 180, cacheWrite: 0 });
      assert.ok(Math.abs(result.usage.costUsd - (20 * 1 + 10 * 10 + 180 * 0.1) / 1e6) < 1e-9);
      if (name === "anthropic") {
        assert.deepEqual(seen[0].body.cache_control, { type: "ephemeral" }, "Anthropic caches only when asked");
        assert.ok(seen[0].body.max_tokens >= 32_000, "an unknown model isn't held to the SDK's 4,096");
      }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      server.close();
    }
  });
}
