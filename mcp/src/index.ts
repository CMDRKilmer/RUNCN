#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_PORT } from './protocol.js';
import { createPrunMcpServer } from './tools.js';
import { WsBridge } from './ws-bridge.js';

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    console.error(
      `[refined-prun-mcp] Invalid RPRUN_MCP_PORT="${raw}", falling back to ${DEFAULT_PORT}.`,
    );
    return DEFAULT_PORT;
  }
  return parsed;
}

async function main(): Promise<void> {
  const port = parsePort(process.env.RPRUN_MCP_PORT);
  const token = process.env.RPRUN_MCP_TOKEN ?? '';
  const allowAnyOrigin = process.env.RPRUN_MCP_ALLOW_ANY_ORIGIN === '1';

  const bridge = new WsBridge({
    port,
    token,
    allowAnyOrigin,
  });

  await bridge.start();

  const mcpServer = createPrunMcpServer(bridge);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.error(`[refined-prun-mcp] Shutting down (${signal})...`);
    try {
      await mcpServer.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    try {
      await bridge.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await mcpServer.connect(transport);
  mcpServer.server.onclose = () => {
    void shutdown('transport closed');
  };
  process.stdin.once('end', () => {
    void shutdown('stdin ended');
  });
  process.stdin.once('close', () => {
    void shutdown('stdin closed');
  });
  console.error('[refined-prun-mcp] MCP stdio server ready.');
}

main().catch(err => {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  console.error(`[refined-prun-mcp] Fatal startup error: ${message}`);
  process.exit(1);
});
