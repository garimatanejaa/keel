import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { ToolSet } from "ai";
import type { McpServerConfig } from "./config.js";
import { log } from "./log.js";

/**
 * Connect a stage's MCP servers (stdio, http or sse, in Claude Code's .mcp.json shape) and expose
 * their tools as mcp__<server>__<tool>, the names Keel's MCP hints and logs already use.
 * A server that can't start is skipped with a warning; the stage falls back to the built-in tools.
 */
export interface McpConnection {
  tools: ToolSet;
  close(): Promise<void>;
}

/** Providers cap tool names at 64 characters of [A-Za-z0-9_-]. */
export function mcpToolName(server: string, toolName: string) {
  return `mcp__${server}__${toolName}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

export async function connectMcp(servers: Record<string, Omit<McpServerConfig, "keel">>, cwd: string): Promise<McpConnection> {
  const clients: MCPClient[] = [];
  const tools: ToolSet = {};
  for (const [name, server] of Object.entries(servers)) {
    try {
      const transport = server.url
        ? { type: server.type === "sse" ? ("sse" as const) : ("http" as const), url: server.url, headers: server.headers }
        : new StdioMCPTransport({ command: server.command as string, args: server.args, env: server.env, cwd, stderr: "ignore" });
      const client = await createMCPClient({ transport, onUncaughtError: (e) => log.warn(`MCP server "${name}": ${e instanceof Error ? e.message : String(e)}`) });
      clients.push(client);
      for (const [toolName, t] of Object.entries(await client.tools())) tools[mcpToolName(name, toolName)] = t;
    } catch (e) {
      log.warn(`Couldn't connect to the MCP server "${name}" (${e instanceof Error ? e.message : String(e)}). Carrying on without it.`);
    }
  }
  return {
    tools,
    close: async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
    },
  };
}
