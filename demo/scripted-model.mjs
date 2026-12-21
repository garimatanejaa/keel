// A stand-in for Anthropic's Messages API that answers from a script, so the real `keel` command can
// run start to finish without an API key: in the end-to-end test, and in `npm run demo`.
//
// Only the model's words are scripted. Keel's HTTP calls, tools, sandbox, git and tests are all real,
// and so is the token accounting: each request is measured (about 4 characters a token), and the part
// that repeats the start of an earlier request counts as a cache read, as the provider's cache would.
import { createServer } from "node:http";

const tokens = (chars) => Math.ceil(chars / 4);

/** The conversation as one string per message, in the order a provider caches it. */
const pieces = (body) => [JSON.stringify(body.tools ?? []), JSON.stringify(body.system ?? ""), ...body.messages.map((m) => JSON.stringify(m.content).replace(/,"cache_control":\{[^}]*\}/g, ""))];

function cachedChars(now, seen) {
  let best = 0;
  for (const before of seen) {
    let same = 0;
    for (let i = 0; i < now.length && now[i] === before[i]; i++) same += now[i].length;
    best = Math.max(best, same);
  }
  return best;
}

const textIn = (message) => (typeof message.content === "string" ? message.content : message.content.filter((p) => p.type === "text").map((p) => p.text).join("\n"));

/**
 * `respond` gets { prompt, step, body }: the last message Keel wrote, and how many times the model has
 * already answered since (0, then 1 after its first tool calls…). It returns the answer's text, or an
 * array of { name, input } tool calls, or { status, message } for an API error.
 */
export async function startScriptedModel(respond, { delayMs = 0 } = {}) {
  const requests = [];
  const seen = [];
  let ids = 0;

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = (status, json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    if (req.url !== "/v1/messages") return reply(404, { type: "error", error: { type: "not_found_error", message: `no route ${req.url}` } });

    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const asked = body.messages.findLastIndex((m) => m.role === "user" && textIn(m));
    const call = { body, headers: req.headers, prompt: textIn(body.messages[asked]), step: body.messages.slice(asked).filter((m) => m.role === "assistant").length };
    requests.push(call);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));

    const answer = respond(call);
    if (answer?.status) return reply(answer.status, { type: "error", error: { type: "api_error", message: answer.message } });
    const content = Array.isArray(answer)
      ? answer.map((t) => ({ type: "tool_use", id: `toolu_${++ids}`, name: t.name, input: t.input }))
      : [{ type: "text", text: answer }];

    const now = pieces(body);
    const total = tokens(now.join("").length);
    const cached = tokens(cachedChars(now, seen));
    seen.push(now);
    reply(200, {
      id: `msg_${++ids}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content,
      stop_reason: Array.isArray(answer) ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, cache_read_input_tokens: cached, cache_creation_input_tokens: total - cached, output_tokens: tokens(JSON.stringify(content).length) },
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
}
