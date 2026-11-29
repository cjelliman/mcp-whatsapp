#!/usr/bin/env node
import fs from "node:fs";
import qrcode from "qrcode-terminal";
import { getConfig } from "./config.js";
import { WhatsAppStore } from "./store.js";
import { WhatsAppClient } from "./whatsapp.js";

function parseArgs(argv: string[]): { phone?: string; reset: boolean } {
  let phone: string | undefined;
  let reset = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--reset") {
      reset = true;
    } else if (arg === "--phone" && argv[i + 1]) {
      phone = argv[++i];
    } else if (arg.startsWith("--phone=")) {
      phone = arg.slice("--phone=".length);
    }
  }

  return { phone, reset };
}

async function main(): Promise<void> {
  const { phone, reset } = parseArgs(process.argv.slice(2));
  const config = getConfig();

  if (reset) {
    console.log(`Clearing existing WhatsApp session in ${config.authDir}...`);
    fs.rmSync(config.authDir, { recursive: true, force: true });
    fs.mkdirSync(config.authDir, { recursive: true, mode: 0o700 });
  }

  console.log(`WhatsApp MCP Login`);
  console.log(`Data directory: ${config.dataDir}`);
  if (phone) {
    console.log(`Using phone-number pairing code for: ${phone}`);
  } else {
    console.log(
      `Open WhatsApp on your phone -> Settings -> Linked Devices -> Link a Device, then scan the QR code below.`
    );
  }
  console.log("");

  const store = new WhatsAppStore(config.dbPath);
  const wa = new WhatsAppClient(config, store);

  let settleTimer: NodeJS.Timeout | null = null;
  let connected = false;

  const scheduleStatusHint = () => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      const stats = store.getStats();
      console.log(
        `\nInitial sync settled! Stored ${stats.chats} chats, ${stats.contacts} contacts, ${stats.messages} messages.`
      );
      console.log(
        `You can press Ctrl+C now — your session is saved and Antigravity's whatsapp-mcp server will connect automatically.`
      );
    }, 8_000);
  };

  await wa.connect({
    mode: "login",
    pairingPhone: phone,
    onQr: (qr) => {
      console.log("\nScan this QR code with WhatsApp on your phone:\n");
      qrcode.generate(qr, { small: true });
    },
    onConnected: (user) => {
      connected = true;
      console.log(`\nConnected as ${user.name ?? "WhatsApp User"} (${user.id})`);
      console.log("Waiting for initial chat/message history sync...");
      scheduleStatusHint();
    },
    onHistorySync: (summary) => {
      const stats = store.getStats();
      console.log(
        `Synced batch (+${summary.chats} chats, +${summary.contacts} contacts, +${summary.messages} messages) -> Total: ${stats.chats} chats, ${stats.contacts} contacts, ${stats.messages} messages`
      );
      if (connected) {
        scheduleStatusHint();
      }
    },
    onLoggedOut: () => {
      console.error(
        "\nSession was logged out. Re-run with `npm run login -- --reset` to start a fresh pairing."
      );
      void shutdown(1);
    },
  });

  const shutdown = async (code = 0) => {
    if (settleTimer) clearTimeout(settleTimer);
    await wa.close();
    store.close();
    process.exit(code);
  };

  process.on("SIGINT", () => {
    console.log("\nExiting login helper. Your WhatsApp session has been saved.");
    void shutdown(0);
  });
  process.on("SIGTERM", () => void shutdown(0));
}

main().catch((err) => {
  console.error("Login error:", err);
  process.exit(1);
});
