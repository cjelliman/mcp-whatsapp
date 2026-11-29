import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isJidGroup,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
  type AnyMessageContent,
  type GroupMetadata,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import type { AppConfig } from "./config.js";
import { logStderr } from "./config.js";
import { WhatsAppStore } from "./store.js";

export type ConnectionStatus =
  | "unauthenticated"
  | "connecting"
  | "qr_required"
  | "connected"
  | "disconnected"
  | "logged_out";

export interface WhatsAppClientStatus {
  status: ConnectionStatus;
  authenticated: boolean;
  accountJid: string | null;
  accountName: string | null;
  lastError: string | null;
  dataDir: string;
  stats: {
    chats: number;
    contacts: number;
    messages: number;
  };
}

export interface ConnectOptions {
  mode: "mcp" | "login";
  pairingPhone?: string;
  onQr?: (qr: string) => void;
  onConnected?: (user: { id: string; name?: string }) => void;
  onHistorySync?: (summary: {
    chats: number;
    contacts: number;
    messages: number;
    progress?: number | null;
    isLatest?: boolean;
  }) => void;
  onLoggedOut?: () => void;
}

const MIME_BY_EXT: Record<string, { mime: string; kind: "image" | "video" | "audio" | "document" }> = {
  ".jpg": { mime: "image/jpeg", kind: "image" },
  ".jpeg": { mime: "image/jpeg", kind: "image" },
  ".png": { mime: "image/png", kind: "image" },
  ".webp": { mime: "image/webp", kind: "image" },
  ".gif": { mime: "image/gif", kind: "image" },
  ".mp4": { mime: "video/mp4", kind: "video" },
  ".mov": { mime: "video/quicktime", kind: "video" },
  ".mkv": { mime: "video/x-matroska", kind: "video" },
  ".webm": { mime: "video/webm", kind: "video" },
  ".mp3": { mime: "audio/mpeg", kind: "audio" },
  ".ogg": { mime: "audio/ogg; codecs=opus", kind: "audio" },
  ".opus": { mime: "audio/ogg; codecs=opus", kind: "audio" },
  ".m4a": { mime: "audio/mp4", kind: "audio" },
  ".wav": { mime: "audio/wav", kind: "audio" },
  ".pdf": { mime: "application/pdf", kind: "document" },
  ".txt": { mime: "text/plain", kind: "document" },
  ".csv": { mime: "text/csv", kind: "document" },
  ".json": { mime: "application/json", kind: "document" },
  ".zip": { mime: "application/zip", kind: "document" },
  ".doc": { mime: "application/msword", kind: "document" },
  ".docx": {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    kind: "document",
  },
  ".xls": { mime: "application/vnd.ms-excel", kind: "document" },
  ".xlsx": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    kind: "document",
  },
  ".ppt": { mime: "application/vnd.ms-powerpoint", kind: "document" },
  ".pptx": {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    kind: "document",
  },
};

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/ogg": ".ogg",
  "audio/ogg; codecs=opus": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
};

export class WhatsAppClient {
  private readonly config: AppConfig;
  public readonly store: WhatsAppStore;
  private sock: WASocket | null = null;
  private status: ConnectionStatus = "unauthenticated";
  private accountJid: string | null = null;
  private accountName: string | null = null;
  private lastError: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private connectOptions: ConnectOptions | null = null;
  private pairingCodeRequested = false;

  constructor(config: AppConfig, store: WhatsAppStore) {
    this.config = config;
    this.store = store;
    if (this.hasAuthCredentials()) {
      this.status = "disconnected";
    }
  }

  hasAuthCredentials(): boolean {
    const credsPath = path.join(this.config.authDir, "creds.json");
    if (!fs.existsSync(credsPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(credsPath, "utf8")) as {
        registered?: boolean;
        me?: { id?: string };
      };
      return Boolean(parsed.registered || parsed.me?.id);
    } catch {
      return false;
    }
  }

  getStatus(): WhatsAppClientStatus {
    const authenticated = this.hasAuthCredentials();
    if (
      authenticated &&
      this.status === "unauthenticated" &&
      this.connectOptions?.mode === "mcp" &&
      !this.shuttingDown
    ) {
      void this.openSocket().catch((err) => {
        logStderr("ERROR", `Auto-connect error: ${String(err)}`);
      });
    }
    return {
      status: this.status,
      authenticated,
      accountJid: this.accountJid,
      accountName: this.accountName,
      lastError: this.lastError,
      dataDir: this.config.dataDir,
      stats: this.store.getStats(),
    };
  }

  async connect(options: ConnectOptions): Promise<void> {
    this.connectOptions = options;
    this.shuttingDown = false;

    if (options.mode === "mcp" && !this.hasAuthCredentials()) {
      this.status = "unauthenticated";
      this.lastError =
        "WhatsApp account is not paired yet. Run `npm run login` in the whatsapp-mcp directory to scan the QR code.";
      logStderr("WARN", this.lastError);
      return;
    }

    await this.openSocket();
  }

  private async openSocket(): Promise<void> {
    if (this.shuttingDown || !this.connectOptions) return;

    this.status = "connecting";
    this.lastError = null;

    const { state, saveCreds } = await useMultiFileAuthState(this.config.authDir);

    let version: [number, number, number] | undefined;
    try {
      const fetched = await fetchLatestBaileysVersion();
      version = fetched.version;
    } catch (err) {
      logStderr(
        "WARN",
        `Could not fetch latest WhatsApp Web version, using bundled default: ${String(err)}`
      );
    }

    const logger = pino({ level: "silent" }, pino.destination(2));

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      logger,
      browser: Browsers.macOS("Antigravity MCP"),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      shouldIgnoreJid: (jid) => jid === "status@broadcast",
    });

    this.sock = sock;

    sock.ev.on("creds.update", async () => {
      try {
        await saveCreds();
      } catch (err) {
        logStderr("ERROR", `Failed to persist auth credentials: ${String(err)}`);
      }
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.status = "qr_required";
        if (this.connectOptions?.mode === "login") {
          if (this.connectOptions.pairingPhone && !this.pairingCodeRequested) {
            this.pairingCodeRequested = true;
            try {
              const digits = this.connectOptions.pairingPhone.replace(/[^\d]/g, "");
              const code = await sock.requestPairingCode(digits);
              process.stderr.write(
                `\nPairing code for +${digits}: ${code}\n` +
                  `In WhatsApp on your phone: Settings -> Linked Devices -> Link a Device -> Link with phone number instead.\n\n`
              );
            } catch (err) {
              logStderr("ERROR", `Failed to request pairing code: ${String(err)}`);
              this.connectOptions.onQr?.(qr);
            }
          } else if (!this.connectOptions.pairingPhone) {
            this.connectOptions.onQr?.(qr);
          }
        } else {
          this.lastError =
            "WhatsApp session requires re-authentication. Run `npm run login` to scan a fresh QR code.";
          logStderr("WARN", this.lastError);
          try {
            sock.end(undefined);
          } catch {
            // ignore
          }
        }
      }

      if (connection === "open") {
        this.status = "connected";
        this.reconnectAttempts = 0;
        this.lastError = null;
        this.accountJid = sock.user?.id ?? null;
        this.accountName = sock.user?.name ?? null;
        logStderr(
          "INFO",
          `Connected to WhatsApp as ${this.accountName ?? "Unknown"} (${this.accountJid ?? "unknown"})`
        );
        if (sock.user?.id) {
          this.connectOptions?.onConnected?.({
            id: sock.user.id,
            name: sock.user.name,
          });
        }
      }

      if (connection === "close") {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        const reasonText =
          lastDisconnect?.error instanceof Error
            ? lastDisconnect.error.message
            : String(lastDisconnect?.error ?? "connection closed");

        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          this.status = "logged_out";
          this.lastError =
            "WhatsApp device was logged out. Delete auth or re-run `npm run login` to link again.";
          logStderr("WARN", this.lastError);
          this.connectOptions?.onLoggedOut?.();
          return;
        }

        if (this.shuttingDown) {
          this.status = "disconnected";
          return;
        }

        // Do not loop indefinitely if unauthenticated in MCP mode.
        if (this.connectOptions?.mode === "mcp" && !this.hasAuthCredentials()) {
          this.status = "unauthenticated";
          return;
        }

        this.status = "disconnected";
        this.lastError = `Disconnected (${statusCode ?? "unknown"}): ${reasonText}`;
        this.reconnectAttempts += 1;
        const delayMs = Math.min(30_000, 1_500 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 4)));
        logStderr(
          "WARN",
          `${this.lastError}. Reconnecting in ${Math.round(delayMs / 1000)}s...`
        );

        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          void this.openSocket();
        }, delayMs);
      }
    });

    sock.ev.on("messaging-history.set", (data) => {
      try {
        if (data.lidPnMappings?.length) {
          this.store.upsertLidMappings(data.lidPnMappings);
        }
        if (data.contacts?.length) {
          this.store.upsertContacts(data.contacts);
        }
        if (data.chats?.length) {
          this.store.upsertChats(data.chats);
        }
        if (data.messages?.length) {
          this.store.upsertMessages(data.messages);
        }
        this.connectOptions?.onHistorySync?.({
          chats: data.chats?.length ?? 0,
          contacts: data.contacts?.length ?? 0,
          messages: data.messages?.length ?? 0,
          progress: data.progress,
          isLatest: data.isLatest,
        });
      } catch (err) {
        logStderr("ERROR", `Error processing history sync: ${String(err)}`);
      }
    });

    sock.ev.on("lid-mapping.update", (mapping) => {
      try {
        this.store.upsertLidMappings([mapping]);
      } catch (err) {
        logStderr("ERROR", `Error storing lid mapping: ${String(err)}`);
      }
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      try {
        this.store.upsertContacts(contacts);
      } catch (err) {
        logStderr("ERROR", `Error upserting contacts: ${String(err)}`);
      }
    });

    sock.ev.on("contacts.update", (contacts) => {
      try {
        this.store.upsertContacts(contacts);
      } catch (err) {
        logStderr("ERROR", `Error updating contacts: ${String(err)}`);
      }
    });

    sock.ev.on("chats.upsert", (chats) => {
      try {
        this.store.upsertChats(chats);
      } catch (err) {
        logStderr("ERROR", `Error upserting chats: ${String(err)}`);
      }
    });

    sock.ev.on("chats.update", (chats) => {
      try {
        this.store.upsertChats(chats);
      } catch (err) {
        logStderr("ERROR", `Error updating chats: ${String(err)}`);
      }
    });

    sock.ev.on("chats.delete", (jids) => {
      try {
        this.store.deleteChats(jids);
      } catch (err) {
        logStderr("ERROR", `Error deleting chats: ${String(err)}`);
      }
    });

    sock.ev.on("groups.upsert", (groups) => {
      try {
        this.store.upsertGroups(groups);
      } catch (err) {
        logStderr("ERROR", `Error upserting groups: ${String(err)}`);
      }
    });

    sock.ev.on("groups.update", (groups) => {
      try {
        this.store.upsertGroups(groups);
      } catch (err) {
        logStderr("ERROR", `Error updating groups: ${String(err)}`);
      }
    });

    sock.ev.on("messages.upsert", (upsert) => {
      try {
        this.store.upsertMessages(upsert.messages);
      } catch (err) {
        logStderr("ERROR", `Error upserting messages: ${String(err)}`);
      }
    });
  }

  private async ensureConnected(timeoutMs = 15_000): Promise<WASocket> {
    if (this.status === "connected" && this.sock) {
      return this.sock;
    }

    if (!this.hasAuthCredentials()) {
      throw new Error(
        "WhatsApp is not linked yet. Run `npm run login` in the whatsapp-mcp folder and scan the QR code with WhatsApp on your phone."
      );
    }

    if (this.status === "logged_out") {
      throw new Error(
        "WhatsApp session was logged out. Re-run `npm run login` in the whatsapp-mcp folder to pair again."
      );
    }

    // If not currently connecting, kick off a reconnect.
    if (this.status === "disconnected" && !this.reconnectTimer && this.connectOptions) {
      void this.openSocket();
    }

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const currentStatus = this.status as ConnectionStatus;
      if (currentStatus === "connected" && this.sock) {
        return this.sock;
      }
      if (currentStatus === "logged_out" || currentStatus === "qr_required") {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    throw new Error(
      `WhatsApp client is not connected (status: ${this.status}${
        this.lastError ? `, detail: ${this.lastError}` : ""
      }).`
    );
  }

  async sendTextMessage(
    recipient: string,
    text: string,
    replyToMessageId?: string
  ): Promise<{ messageId: string | null; chatJid: string; timestamp: number }> {
    const sock = await this.ensureConnected();
    const jid = this.store.resolveSendJid(recipient);

    let quoted: WAMessage | undefined;
    if (replyToMessageId) {
      const found = this.store.getRawMessage(replyToMessageId, jid);
      if (found?.raw) {
        quoted = found.raw;
      }
    }

    const sent = await sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
    if (sent) {
      this.store.upsertMessages([sent]);
    }

    return {
      messageId: sent?.key?.id ?? null,
      chatJid: jid,
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  async sendMediaMessage(options: {
    recipient: string;
    filePath: string;
    caption?: string;
    mediaType?: "auto" | "image" | "video" | "audio" | "document";
    filename?: string;
    ptt?: boolean;
  }): Promise<{ messageId: string | null; chatJid: string; mediaType: string; filename: string }> {
    const sock = await this.ensureConnected();
    const resolvedPath = path.resolve(options.filePath);

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
      throw new Error(`File not found: ${resolvedPath}`);
    }

    const jid = this.store.resolveSendJid(options.recipient);
    const ext = path.extname(resolvedPath).toLowerCase();
    const inferred = MIME_BY_EXT[ext] ?? {
      mime: "application/octet-stream",
      kind: "document" as const,
    };

    const kind =
      options.mediaType && options.mediaType !== "auto"
        ? options.mediaType
        : inferred.kind;
    const filename = options.filename?.trim() || path.basename(resolvedPath);
    const buffer = fs.readFileSync(resolvedPath);

    let content: AnyMessageContent;
    switch (kind) {
      case "image":
        content = {
          image: buffer,
          mimetype: inferred.mime,
          ...(options.caption ? { caption: options.caption } : {}),
        };
        break;
      case "video":
        content = {
          video: buffer,
          mimetype: inferred.mime,
          ...(options.caption ? { caption: options.caption } : {}),
        };
        break;
      case "audio":
        content = {
          audio: buffer,
          mimetype: inferred.mime,
          ptt: Boolean(options.ptt),
        };
        break;
      case "document":
      default:
        content = {
          document: buffer,
          mimetype: inferred.mime,
          fileName: filename,
          ...(options.caption ? { caption: options.caption } : {}),
        };
        break;
    }

    const sent = await sock.sendMessage(jid, content);
    if (sent) {
      this.store.upsertMessages([sent]);
    }

    return {
      messageId: sent?.key?.id ?? null,
      chatJid: jid,
      mediaType: kind,
      filename,
    };
  }

  async downloadMedia(options: {
    messageId: string;
    chatJid?: string;
    outputPath?: string;
  }): Promise<{ filePath: string; bytes: number; mimetype: string | null }> {
    const sock = await this.ensureConnected();
    const found = this.store.getRawMessage(options.messageId, options.chatJid);
    if (!found || !found.raw) {
      throw new Error(
        `Message "${options.messageId}" was not found in the local message store or does not have raw media metadata.`
      );
    }

    const logger = pino({ level: "silent" }, pino.destination(2));
    const buffer = (await downloadMediaMessage(
      found.raw,
      "buffer",
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      }
    )) as Buffer;

    const mime = found.message.mediaMimetype;
    const defaultExt = (mime && EXT_BY_MIME[mime]) || ".bin";
    const safeFilename =
      found.message.mediaFilename?.replace(/[^\w.-]/g, "_") ||
      `${found.message.id}${defaultExt}`;

    const targetPath = options.outputPath
      ? path.resolve(options.outputPath)
      : path.join(this.config.downloadsDir, safeFilename);

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, buffer);

    return {
      filePath: targetPath,
      bytes: buffer.length,
      mimetype: mime,
    };
  }

  async getGroupMetadata(groupJid: string): Promise<GroupMetadata | null> {
    const jid = this.store.resolveChatJid(groupJid);
    if (!isJidGroup(jid)) return null;
    const sock = await this.ensureConnected();
    const metadata = await sock.groupMetadata(jid);
    this.store.upsertGroups([metadata]);
    return metadata;
  }

  async markChatRead(chatJid: string, messageIds?: string[]): Promise<{ markedCount: number; chatJid: string }> {
    const sock = await this.ensureConnected();
    const jid = this.store.resolveChatJid(chatJid);

    let keys: Array<{ remoteJid: string; id: string; participant?: string }>;
    if (messageIds?.length) {
      keys = messageIds.map((id) => {
        const found = this.store.getRawMessage(id, jid);
        return {
          remoteJid: jid,
          id,
          ...(found?.message.senderJid && isJidGroup(jid)
            ? { participant: found.message.senderJid }
            : {}),
        };
      });
    } else {
      const recent = this.store
        .listMessages({ chatJid: jid, limit: 10 })
        .filter((m) => !m.fromMe);
      keys = recent.map((m) => ({
        remoteJid: jid,
        id: m.id,
        ...(m.senderJid && isJidGroup(jid) ? { participant: m.senderJid } : {}),
      }));
    }

    if (keys.length > 0) {
      await sock.readMessages(keys);
    }

    return { markedCount: keys.length, chatJid: jid };
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
  }
}
