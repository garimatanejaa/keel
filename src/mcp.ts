import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { ToolSet } from "ai";
import { expandEnv, type McpServerConfig } from "./config.js";
import { log } from "./log.js";
import { globToRegExp } from "./tools.js";

/**
 * Connect a stage's MCP servers (stdio, http or sse, in Claude Code's .mcp.json shape) and expose
 * their tools as mcp__<server>__<tool>, the names Keel's MCP hints and logs already use.
 * A server that can't start is skipped with a warning; the stage falls back to the built-in tools.
 */
export interface McpConnection {
  tools: ToolSet;
  close(): Promise<void>;
}

/** Long enough for a first `npx -y` to download the server. */
const CONNECT_TIMEOUT_MS = 60_000;

/** Providers cap tool names at 64 characters of [A-Za-z0-9_-]. */
export function mcpToolName(server: string, toolName: string) {
  return `mcp__${server}__${toolName}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

function transportFor(server: McpServerConfig, cwd: string) {
  const { command, args, env, url, headers, type } = expandEnv(server);
  if (url) return { type: type === "sse" ? ("sse" as const) : ("http" as const), url, headers };
  return new StdioMCPTransport({ command: command as string, args, env, cwd, stderr: "ignore" });
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function connectMcp(servers: Record<string, McpServerConfig>, cwd: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<McpConnection> {
  const clients: MCPClient[] = [];
  const tools: ToolSet = {};
  for (const [name, server] of Object.entries(servers)) {
    const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
    let transport: ReturnType<typeof transportFor> | undefined;
    try {
      transport = transportFor(server, cwd);
      const client = await within(timeoutMs, createMCPClient({ transport, onUncaughtError: (e) => log.warn(`MCP server "${name}": ${reason(e)}`) }));
      clients.push(client);
      const wanted = server.keel?.tools?.map(globToRegExp);
      for (const [toolName, t] of Object.entries(await within(timeoutMs, client.tools()))) {
        if (!wanted || wanted.some((re) => re.test(toolName))) tools[mcpToolName(name, toolName)] = t;
      }
    } catch (e) {
      if (transport instanceof StdioMCPTransport) await transport.close().catch(() => {}); // don't leave a hung server behind
      log.warn(`Couldn't connect to the MCP server "${name}" (${reason(e)}). Carrying on without it.`);
    }
  }
  return {
    tools,
    close: async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
    },
  };
}
