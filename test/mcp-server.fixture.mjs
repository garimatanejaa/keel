// A tiny stdio MCP server for the tests. With --hang it starts but never answers.
import { createInterface } from "node:readline";

const tools = ["search_code", "get_file", "delete_repo"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: { q: { type: "string" } } } }));
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (process.argv.includes("--hang") || id === undefined) return;
  if (method === "initialize") reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  else if (method === "tools/list") reply(id, { tools });
  else if (method === "tools/call") reply(id, { content: [{ type: "text", text: `${params.name}(${params.arguments.q}) as ${process.env.MCP_USER}` }] });
});
