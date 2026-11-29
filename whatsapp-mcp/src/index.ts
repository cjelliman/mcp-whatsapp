#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getConfig, logStderr } from "./config.js";
import { createWhatsAppMcpServer } from "./mcp.js";
import { WhatsAppStore } from "./store.js";
import { WhatsAppClient } from "./whatsapp.js";

// Safeguard: MCP stdio transport owns stdout exclusively. Redirect any stray console.log to stderr.
console.log = (...args: unknown[]) => {
  process.stderr.write(`${args.map(String).join(" ")}\n`);
};

async function main(): Promise<void> {
  const config = getConfig();
  const store = new WhatsAppStore(config.dbPath);
  const wa = new WhatsAppClient(config, store);
  const server = createWhatsAppMcpServer(config, store, wa);

  // Start WhatsApp connection in background (non-blocking so MCP handshake is instant).
  void wa.connect({ mode: "mcp" }).catch((err) => {
    logStderr("ERROR", `Background WhatsApp connect error: ${String(err)}`);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logStderr(
    "INFO",
    `whatsapp-mcp stdio server running (dataDir: ${config.dataDir})`
  );

  const shutdown = async () => {
    logStderr("INFO", "Shutting down whatsapp-mcp...");
    await wa.close();
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  logStderr("ERROR", `Fatal error in whatsapp-mcp: ${String(err)}`);
  process.exit(1);
});
