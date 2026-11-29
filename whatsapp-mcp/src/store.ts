import { DatabaseSync } from "node:sqlite";
import {
  getContentType,
  isJidGroup,
  jidNormalizedUser,
  type Chat,
  type ChatUpdate,
  type Contact,
  type GroupMetadata,
  type LIDMapping,
  type WAMessage,
  type proto,
} from "@whiskeysockets/baileys";

export interface StoredChat {
  jid: string;
  name: string | null;
  isGroup: boolean;
  unreadCount: number;
  lastMessageTimestamp: number;
  lastMessageIso: string | null;
  lastMessagePreview: string | null;
  archived: boolean;
  pinned: boolean;
}

export interface StoredContact {
  jid: string;
  lid: string | null;
  phone: string | null;
  name: string | null;
  notify: string | null;
  verifiedName: string | null;
}

export interface StoredMessage {
  id: string;
  chatJid: string;
  senderJid: string | null;
  senderName: string | null;
  fromMe: boolean;
  timestamp: number;
  timestampIso: string;
  messageType: string;
  text: string | null;
  caption: string | null;
  mediaMimetype: string | null;
  mediaFilename: string | null;
  quotedMessageId: string | null;
}

export interface StoreStats {
  chats: number;
  contacts: number;
  messages: number;
}

function toUnixSeconds(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "bigint") {
    const n = Number(value);
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }
  if (typeof value === "object" && value !== null) {
    if ("toNumber" in value && typeof (value as { toNumber?: unknown }).toNumber === "function") {
      const num = (value as { toNumber: () => number }).toNumber();
      return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    }
    if (
      "low" in value &&
      typeof (value as { low?: unknown }).low === "number" &&
      "high" in value &&
      typeof (value as { high?: unknown }).high === "number"
    ) {
      const low = (value as { low: number }).low >>> 0;
      const high = (value as { high: number }).high >>> 0;
      const num = high * 4294967296 + low;
      return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    }
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) {
      return parsed > 1e12 ? Math.floor(parsed / 1000) : Math.floor(parsed);
    }
  }
  return 0;
}

function toIso(unixSeconds: number): string | null {
  if (!unixSeconds || unixSeconds <= 0) return null;
  return new Date(unixSeconds * 1000).toISOString();
}

export function normalizeJid(jid: string): string {
  const trimmed = jid.trim();
  if (!trimmed) return trimmed;
  if (trimmed.includes("@")) {
    return jidNormalizedUser(trimmed);
  }
  const digits = trimmed.replace(/[^\d]/g, "");
  if (digits.length >= 7) {
    return `${digits}@s.whatsapp.net`;
  }
  return trimmed;
}

export function phoneFromJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  if (jid.endsWith("@s.whatsapp.net")) {
    const user = jid.split("@")[0]?.split(":")[0];
    if (user && /^\d+$/.test(user)) {
      return user;
    }
  }
  return null;
}

export function serializeWAMessage(msg: WAMessage): string {
  return JSON.stringify(msg, (_key, val: unknown) => {
    if (val instanceof Uint8Array) {
      return { __type: "Uint8Array", data: Buffer.from(val).toString("base64") };
    }
    if (typeof val === "bigint") {
      return Number(val);
    }
    return val;
  });
}

export function deserializeWAMessage(rawJson: string): WAMessage {
  return JSON.parse(rawJson, (_key, val: unknown) => {
    if (
      val &&
      typeof val === "object" &&
      "__type" in val &&
      (val as { __type?: unknown }).__type === "Uint8Array" &&
      "data" in val &&
      typeof (val as { data?: unknown }).data === "string"
    ) {
      return Buffer.from((val as { data: string }).data, "base64");
    }
    return val;
  }) as WAMessage;
}

function unwrapMessageContent(
  content: proto.IMessage | null | undefined
): proto.IMessage | null | undefined {
  let current = content;
  for (let depth = 0; depth < 6 && current; depth++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.editedMessage?.message) {
      current = current.editedMessage.message;
    } else {
      break;
    }
  }
  return current;
}

interface ExtractedMessage {
  messageType: string;
  text: string | null;
  caption: string | null;
  mediaMimetype: string | null;
  mediaFilename: string | null;
  quotedMessageId: string | null;
  preview: string;
}

function extractMessageContent(msg: WAMessage): ExtractedMessage {
  const unwrapped = unwrapMessageContent(msg.message);
  if (!unwrapped) {
    return {
      messageType: "unknown",
      text: null,
      caption: null,
      mediaMimetype: null,
      mediaFilename: null,
      quotedMessageId: null,
      preview: "[non-text event]",
    };
  }

  const contentType = getContentType(unwrapped) ?? "unknown";
  let text: string | null = null;
  let caption: string | null = null;
  let mediaMimetype: string | null = null;
  let mediaFilename: string | null = null;
  let quotedMessageId: string | null = null;

  const extractQuoted = (ctx?: proto.IContextInfo | null) => {
    if (ctx?.stanzaId) {
      quotedMessageId = ctx.stanzaId;
    }
  };

  switch (contentType) {
    case "conversation":
      text = unwrapped.conversation ?? null;
      break;
    case "extendedTextMessage":
      text = unwrapped.extendedTextMessage?.text ?? null;
      extractQuoted(unwrapped.extendedTextMessage?.contextInfo);
      break;
    case "imageMessage":
      caption = unwrapped.imageMessage?.caption ?? null;
      mediaMimetype = unwrapped.imageMessage?.mimetype ?? "image/jpeg";
      extractQuoted(unwrapped.imageMessage?.contextInfo);
      break;
    case "videoMessage":
      caption = unwrapped.videoMessage?.caption ?? null;
      mediaMimetype = unwrapped.videoMessage?.mimetype ?? "video/mp4";
      extractQuoted(unwrapped.videoMessage?.contextInfo);
      break;
    case "audioMessage":
      mediaMimetype = unwrapped.audioMessage?.mimetype ?? "audio/ogg";
      extractQuoted(unwrapped.audioMessage?.contextInfo);
      break;
    case "documentMessage":
      caption = unwrapped.documentMessage?.caption ?? null;
      mediaMimetype = unwrapped.documentMessage?.mimetype ?? "application/octet-stream";
      mediaFilename = unwrapped.documentMessage?.fileName ?? null;
      extractQuoted(unwrapped.documentMessage?.contextInfo);
      break;
    case "stickerMessage":
      mediaMimetype = unwrapped.stickerMessage?.mimetype ?? "image/webp";
      extractQuoted(unwrapped.stickerMessage?.contextInfo);
      break;
    case "locationMessage": {
      const loc = unwrapped.locationMessage;
      text = `[location: ${loc?.degreesLatitude ?? "?"}, ${loc?.degreesLongitude ?? "?"}${
        loc?.name ? ` (${loc.name})` : ""
      }]`;
      extractQuoted(loc?.contextInfo);
      break;
    }
    case "liveLocationMessage": {
      const loc = unwrapped.liveLocationMessage;
      text = `[live location: ${loc?.degreesLatitude ?? "?"}, ${loc?.degreesLongitude ?? "?"}]`;
      extractQuoted(loc?.contextInfo);
      break;
    }
    case "contactMessage":
      text = `[contact: ${unwrapped.contactMessage?.displayName ?? "unknown"}]`;
      extractQuoted(unwrapped.contactMessage?.contextInfo);
      break;
    case "contactsArrayMessage": {
      const names = (unwrapped.contactsArrayMessage?.contacts ?? [])
        .map((c) => c.displayName)
        .filter(Boolean)
        .join(", ");
      text = `[contacts: ${names || "multiple"}]`;
      extractQuoted(unwrapped.contactsArrayMessage?.contextInfo);
      break;
    }
    case "pollCreationMessage":
    case "pollCreationMessageV2":
    case "pollCreationMessageV3": {
      const poll =
        unwrapped.pollCreationMessage ??
        unwrapped.pollCreationMessageV2 ??
        unwrapped.pollCreationMessageV3;
      const options = (poll?.options ?? []).map((o) => o.optionName).filter(Boolean).join(" | ");
      text = `[poll: ${poll?.name ?? ""}${options ? ` (${options})` : ""}]`;
      extractQuoted(poll?.contextInfo);
      break;
    }
    case "reactionMessage":
      text = `[reaction: ${unwrapped.reactionMessage?.text ?? ""}]`;
      quotedMessageId = unwrapped.reactionMessage?.key?.id ?? null;
      break;
    case "protocolMessage":
      if (unwrapped.protocolMessage?.editedMessage) {
        const edited = extractMessageContent({
          ...msg,
          message: unwrapped.protocolMessage.editedMessage,
        });
        return {
          ...edited,
          messageType: `edited:${edited.messageType}`,
        };
      }
      return {
        messageType: "protocolMessage",
        text: null,
        caption: null,
        mediaMimetype: null,
        mediaFilename: null,
        quotedMessageId: null,
        preview: "",
      };
    default:
      text = `[${contentType}]`;
      break;
  }

  let preview = text ?? caption ?? "";
  if (!preview) {
    if (contentType === "imageMessage") preview = "[image]";
    else if (contentType === "videoMessage") preview = "[video]";
    else if (contentType === "audioMessage") {
      preview = unwrapped.audioMessage?.ptt ? "[voice note]" : "[audio]";
    } else if (contentType === "documentMessage") {
      preview = mediaFilename ? `[document: ${mediaFilename}]` : "[document]";
    } else if (contentType === "stickerMessage") preview = "[sticker]";
    else preview = `[${contentType}]`;
  }

  if (preview.length > 200) {
    preview = `${preview.slice(0, 197)}...`;
  }

  return {
    messageType: contentType,
    text,
    caption,
    mediaMimetype,
    mediaFilename,
    quotedMessageId,
    preview,
  };
}

export class WhatsAppStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY,
        name TEXT,
        is_group INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_message_timestamp INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contacts (
        jid TEXT PRIMARY KEY,
        lid TEXT,
        phone TEXT,
        name TEXT,
        notify TEXT,
        verified_name TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lid_mappings (
        lid TEXT PRIMARY KEY,
        pn TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        sender_jid TEXT,
        sender_name TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL,
        message_type TEXT NOT NULL,
        text TEXT,
        caption TEXT,
        media_mimetype TEXT,
        media_filename TEXT,
        quoted_message_id TEXT,
        raw_json TEXT,
        PRIMARY KEY (chat_jid, id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts
        ON messages (chat_jid, timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_messages_ts
        ON messages (timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_messages_id
        ON messages (id);

      CREATE INDEX IF NOT EXISTS idx_chats_last_ts
        ON chats (last_message_timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_contacts_phone
        ON contacts (phone);
    `);

    // Normalize legacy negative sentinel values, remove noisy protocol stubs,
    // and reconcile each chat's last_message_timestamp/preview with its latest real message.
    this.db.exec(`
      UPDATE chats SET pinned = 0 WHERE pinned < 0;
      UPDATE chats SET archived = 0 WHERE archived < 0;
      UPDATE chats SET unread_count = 0 WHERE unread_count < 0;
      DELETE FROM messages WHERE message_type = 'protocolMessage' AND (text IS NULL OR text = '[protocol message]');

      UPDATE chats
      SET
        last_message_timestamp = (
          SELECT MAX(m.timestamp)
          FROM messages m
          WHERE m.chat_jid = chats.jid
            AND m.message_type NOT IN ('protocolMessage', 'unknown')
        ),
        last_message_preview = (
          SELECT COALESCE(
            m.text,
            m.caption,
            CASE m.message_type
              WHEN 'imageMessage' THEN '[image]'
              WHEN 'videoMessage' THEN '[video]'
              WHEN 'audioMessage' THEN '[audio]'
              WHEN 'stickerMessage' THEN '[sticker]'
              WHEN 'documentMessage' THEN COALESCE('[document: ' || m.media_filename || ']', '[document]')
              ELSE '[' || m.message_type || ']'
            END
          )
          FROM messages m
          WHERE m.chat_jid = chats.jid
            AND m.message_type NOT IN ('protocolMessage', 'unknown')
          ORDER BY m.timestamp DESC
          LIMIT 1
        )
      WHERE EXISTS (
        SELECT 1 FROM messages m
        WHERE m.chat_jid = chats.jid
          AND m.message_type NOT IN ('protocolMessage', 'unknown')
      );

      UPDATE chats
      SET last_message_timestamp = 0, last_message_preview = NULL
      WHERE last_message_preview IN ('[protocol message]', '[unknown]', '[non-text event]')
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.chat_jid = chats.jid
            AND m.message_type NOT IN ('protocolMessage', 'unknown')
        );
    `);
  }

  close(): void {
    this.db.close();
  }

  private runInTransaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertLidMappings(mappings: LIDMapping[]): void {
    if (!mappings.length) return;
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT INTO lid_mappings (lid, pn, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(lid) DO UPDATE SET
        pn = excluded.pn,
        updated_at = excluded.updated_at
    `);
    this.runInTransaction(() => {
      for (const m of mappings) {
        if (!m.lid || !m.pn) continue;
        stmt.run(normalizeJid(m.lid), normalizeJid(m.pn), now);
      }
    });
  }

  upsertContacts(contacts: Partial<Contact>[]): void {
    if (!contacts.length) return;
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT INTO contacts (jid, lid, phone, name, notify, verified_name, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        lid = COALESCE(excluded.lid, contacts.lid),
        phone = COALESCE(excluded.phone, contacts.phone),
        name = COALESCE(excluded.name, contacts.name),
        notify = COALESCE(excluded.notify, contacts.notify),
        verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
        updated_at = excluded.updated_at
    `);

    const lidStmt = this.db.prepare(`
      INSERT INTO lid_mappings (lid, pn, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(lid) DO UPDATE SET
        pn = excluded.pn,
        updated_at = excluded.updated_at
    `);

    this.runInTransaction(() => {
      for (const c of contacts) {
        if (!c.id) continue;
        const jid = normalizeJid(c.id);
        const lid = c.lid ? normalizeJid(c.lid) : jid.endsWith("@lid") ? jid : null;
        const pnJid = c.phoneNumber ? normalizeJid(c.phoneNumber) : jid.endsWith("@s.whatsapp.net") ? jid : null;
        const phone = phoneFromJid(pnJid) ?? phoneFromJid(jid);

        stmt.run(
          jid,
          lid,
          phone,
          c.name ?? null,
          c.notify ?? null,
          c.verifiedName ?? null,
          now
        );

        if (lid && pnJid && pnJid.endsWith("@s.whatsapp.net")) {
          lidStmt.run(lid, pnJid, now);
          if (jid !== pnJid) {
            stmt.run(
              pnJid,
              lid,
              phoneFromJid(pnJid),
              c.name ?? null,
              c.notify ?? null,
              c.verifiedName ?? null,
              now
            );
          }
        }
      }
    });
  }

  upsertChats(chats: Array<Partial<Chat> | ChatUpdate>): void {
    if (!chats.length) return;
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT INTO chats (
        jid, name, is_group, unread_count, last_message_timestamp,
        archived, pinned, updated_at
      )
      VALUES (
        ?, ?, ?, COALESCE(?, 0), ?,
        COALESCE(?, 0), COALESCE(?, 0), ?
      )
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, chats.name),
        is_group = excluded.is_group,
        unread_count = COALESCE(?, chats.unread_count),
        last_message_timestamp = MAX(chats.last_message_timestamp, excluded.last_message_timestamp),
        archived = COALESCE(?, chats.archived),
        pinned = COALESCE(?, chats.pinned),
        updated_at = excluded.updated_at
    `);

    this.runInTransaction(() => {
      for (const chat of chats) {
        if (!chat.id) continue;
        if (chat.id === "status@broadcast") continue;
        const jid = normalizeJid(chat.id);
        const isGroup = isJidGroup(jid) ? 1 : 0;
        const name = chat.name ?? chat.displayName ?? null;
        const unread =
          typeof chat.unreadCount === "number" && chat.unreadCount >= 0
            ? chat.unreadCount
            : null;
        const ts = Math.max(
          toUnixSeconds(chat.conversationTimestamp),
          toUnixSeconds(chat.lastMsgTimestamp),
          toUnixSeconds((chat as Chat).lastMessageRecvTimestamp),
          toUnixSeconds((chat as ChatUpdate).timestamp)
        );
        const archived =
          typeof chat.archived === "boolean" ? (chat.archived ? 1 : 0) : null;
        const pinned =
          chat.pinned !== undefined && chat.pinned !== null
            ? Number(chat.pinned) > 0
              ? 1
              : 0
            : null;

        stmt.run(
          jid,
          name,
          isGroup,
          unread,
          ts,
          archived,
          pinned,
          now,
          unread,
          archived,
          pinned
        );
      }
    });
  }

  upsertGroups(groups: Array<Partial<GroupMetadata>>): void {
    if (!groups.length) return;
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT INTO chats (jid, name, is_group, unread_count, last_message_timestamp, archived, pinned, updated_at)
      VALUES (?, ?, 1, 0, 0, 0, 0, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, chats.name),
        is_group = 1,
        updated_at = excluded.updated_at
    `);

    this.runInTransaction(() => {
      for (const g of groups) {
        if (!g.id) continue;
        stmt.run(normalizeJid(g.id), g.subject ?? null, now);
      }
    });
  }

  deleteChats(jids: string[]): void {
    if (!jids.length) return;
    const stmt = this.db.prepare("DELETE FROM chats WHERE jid = ?");
    this.runInTransaction(() => {
      for (const jid of jids) {
        stmt.run(normalizeJid(jid));
      }
    });
  }

  upsertMessages(messages: WAMessage[]): void {
    if (!messages.length) return;
    const now = Math.floor(Date.now() / 1000);

    const msgStmt = this.db.prepare(`
      INSERT INTO messages (
        id, chat_jid, sender_jid, sender_name, from_me, timestamp,
        message_type, text, caption, media_mimetype, media_filename,
        quoted_message_id, raw_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_jid, id) DO UPDATE SET
        sender_jid = COALESCE(excluded.sender_jid, messages.sender_jid),
        sender_name = COALESCE(excluded.sender_name, messages.sender_name),
        timestamp = CASE WHEN excluded.timestamp > 0 THEN excluded.timestamp ELSE messages.timestamp END,
        message_type = excluded.message_type,
        text = COALESCE(excluded.text, messages.text),
        caption = COALESCE(excluded.caption, messages.caption),
        media_mimetype = COALESCE(excluded.media_mimetype, messages.media_mimetype),
        media_filename = COALESCE(excluded.media_filename, messages.media_filename),
        quoted_message_id = COALESCE(excluded.quoted_message_id, messages.quoted_message_id),
        raw_json = COALESCE(excluded.raw_json, messages.raw_json)
    `);

    const chatUpsertStmt = this.db.prepare(`
      INSERT INTO chats (
        jid, name, is_group, unread_count, last_message_timestamp,
        last_message_preview, archived, pinned, updated_at
      )
      VALUES (?, NULL, ?, 0, ?, ?, 0, 0, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_preview = CASE
          WHEN chats.last_message_preview IS NULL OR excluded.last_message_timestamp >= chats.last_message_timestamp
            THEN excluded.last_message_preview
          ELSE chats.last_message_preview
        END,
        last_message_timestamp = MAX(chats.last_message_timestamp, excluded.last_message_timestamp),
        updated_at = excluded.updated_at
    `);

    this.runInTransaction(() => {
      for (const msg of messages) {
        const remoteJid = msg.key?.remoteJid;
        const id = msg.key?.id;
        if (!remoteJid || !id || remoteJid === "status@broadcast") continue;

        const chatJid = normalizeJid(remoteJid);
        const fromMe = msg.key.fromMe ? 1 : 0;
        const senderRaw = msg.key.participant || msg.key.participantAlt || (fromMe ? null : chatJid);
        const senderJid = senderRaw ? normalizeJid(senderRaw) : null;
        const senderName = msg.pushName ?? null;
        const timestamp = toUnixSeconds(msg.messageTimestamp) || now;

        const extracted = extractMessageContent(msg);
        if (
          (extracted.messageType === "protocolMessage" && !extracted.text) ||
          extracted.messageType === "unknown"
        ) {
          continue;
        }

        let rawJson: string | null = null;
        try {
          rawJson = serializeWAMessage(msg);
        } catch {
          rawJson = null;
        }

        msgStmt.run(
          id,
          chatJid,
          senderJid,
          senderName,
          fromMe,
          timestamp,
          extracted.messageType,
          extracted.text,
          extracted.caption,
          extracted.mediaMimetype,
          extracted.mediaFilename,
          extracted.quotedMessageId,
          rawJson
        );

        chatUpsertStmt.run(
          chatJid,
          isJidGroup(chatJid) ? 1 : 0,
          timestamp,
          extracted.preview,
          now
        );
      }
    });
  }

  resolveChatJid(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error("Recipient or chat identifier cannot be empty.");
    }

    const normalized = normalizeJid(trimmed);

    // If it already exists as a chat or is a valid group/newsletter/lid JID, use it.
    const existingChat = this.db
      .prepare("SELECT jid FROM chats WHERE jid = ? LIMIT 1")
      .get(normalized) as { jid: string } | undefined;
    if (existingChat) return existingChat.jid;

    // Check LID mapping in both directions.
    if (normalized.endsWith("@s.whatsapp.net")) {
      const lidRow = this.db
        .prepare("SELECT lid FROM lid_mappings WHERE pn = ? LIMIT 1")
        .get(normalized) as { lid: string } | undefined;
      if (lidRow) {
        const lidChat = this.db
          .prepare("SELECT jid FROM chats WHERE jid = ? LIMIT 1")
          .get(lidRow.lid) as { jid: string } | undefined;
        if (lidChat) return lidChat.jid;
      }
      return normalized;
    }

    if (normalized.includes("@")) {
      return normalized;
    }

    // Try matching by contact or chat name (exact case-insensitive match first, then partial).
    const exactChat = this.db
      .prepare(
        `SELECT c.jid
         FROM chats c
         LEFT JOIN contacts ct ON ct.jid = c.jid
         WHERE LOWER(COALESCE(c.name, ct.name, ct.notify, '')) = LOWER(?)
         ORDER BY c.last_message_timestamp DESC
         LIMIT 1`
      )
      .get(trimmed) as { jid: string } | undefined;
    if (exactChat) return exactChat.jid;

    const exactContact = this.db
      .prepare(
        `SELECT jid FROM contacts
         WHERE LOWER(COALESCE(name, '')) = LOWER(?) OR LOWER(COALESCE(notify, '')) = LOWER(?)
         LIMIT 1`
      )
      .get(trimmed, trimmed) as { jid: string } | undefined;
    if (exactContact) return exactContact.jid;

    throw new Error(
      `Could not resolve "${input}" to a WhatsApp JID. Pass a full phone number with country code (e.g. "15551234567") or a JID from list_chats / search_contacts.`
    );
  }

  resolveSendJid(input: string): string {
    const resolved = this.resolveChatJid(input);
    // If resolved is a LID, prefer the mapped phone JID if available, though Baileys v7 supports both.
    if (resolved.endsWith("@lid")) {
      const mapping = this.db
        .prepare("SELECT pn FROM lid_mappings WHERE lid = ? LIMIT 1")
        .get(resolved) as { pn: string } | undefined;
      if (mapping?.pn) return mapping.pn;
    }
    return resolved;
  }

  private mapChatRow(row: Record<string, unknown>): StoredChat {
    const ts = Number(row.last_message_timestamp ?? 0);
    return {
      jid: String(row.jid),
      name:
        (row.resolved_name as string | null) ??
        (row.name as string | null) ??
        phoneFromJid(String(row.jid)),
      isGroup: Boolean(row.is_group),
      unreadCount: Number(row.unread_count ?? 0),
      lastMessageTimestamp: ts,
      lastMessageIso: toIso(ts),
      lastMessagePreview: (row.last_message_preview as string | null) ?? null,
      archived: Boolean(row.archived),
      pinned: Boolean(row.pinned),
    };
  }

  private mapMessageRow(row: Record<string, unknown>): StoredMessage {
    const ts = Number(row.timestamp ?? 0);
    return {
      id: String(row.id),
      chatJid: String(row.chat_jid),
      senderJid: (row.sender_jid as string | null) ?? null,
      senderName:
        (row.resolved_sender_name as string | null) ??
        (row.sender_name as string | null) ??
        phoneFromJid(row.sender_jid as string | null),
      fromMe: Boolean(row.from_me),
      timestamp: ts,
      timestampIso: toIso(ts) ?? new Date(0).toISOString(),
      messageType: String(row.message_type),
      text: (row.text as string | null) ?? null,
      caption: (row.caption as string | null) ?? null,
      mediaMimetype: (row.media_mimetype as string | null) ?? null,
      mediaFilename: (row.media_filename as string | null) ?? null,
      quotedMessageId: (row.quoted_message_id as string | null) ?? null,
    };
  }

  resolveAllowedJids(entries: string[]): Set<string> {
    const allowed = new Set<string>();
    if (!entries.length) return allowed;

    const expandLinked = (jid: string) => {
      const normalized = normalizeJid(jid);
      if (!normalized) return;
      allowed.add(normalized);

      const byLid = this.db
        .prepare("SELECT pn FROM lid_mappings WHERE lid = ?")
        .all(normalized) as Array<{ pn: string }>;
      for (const row of byLid) {
        if (row.pn) allowed.add(row.pn);
      }

      const byPn = this.db
        .prepare("SELECT lid FROM lid_mappings WHERE pn = ?")
        .all(normalized) as Array<{ lid: string }>;
      for (const row of byPn) {
        if (row.lid) allowed.add(row.lid);
      }

      const contactRows = this.db
        .prepare("SELECT jid, lid FROM contacts WHERE jid = ? OR lid = ?")
        .all(normalized, normalized) as Array<{ jid: string; lid: string | null }>;
      for (const row of contactRows) {
        if (row.jid) allowed.add(row.jid);
        if (row.lid) allowed.add(row.lid);
      }
    };

    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      if (!entry) continue;

      if (entry.includes("@")) {
        expandLinked(entry);
        continue;
      }

      const digitsOnly = entry.replace(/[\s\-()+]/g, "");
      if (/^\d{7,}$/.test(digitsOnly)) {
        expandLinked(`${digitsOnly}@s.whatsapp.net`);
        const phoneMatches = this.db
          .prepare("SELECT jid, lid FROM contacts WHERE phone = ?")
          .all(digitsOnly) as Array<{ jid: string; lid: string | null }>;
        for (const row of phoneMatches) {
          if (row.jid) expandLinked(row.jid);
          if (row.lid) expandLinked(row.lid);
        }
        continue;
      }

      // Exact case-insensitive contact/chat name lookup.
      const chatMatches = this.db
        .prepare("SELECT jid FROM chats WHERE LOWER(TRIM(COALESCE(name, ''))) = LOWER(?)")
        .all(entry) as Array<{ jid: string }>;
      for (const row of chatMatches) {
        if (row.jid) expandLinked(row.jid);
      }

      const contactMatches = this.db
        .prepare(
          `SELECT jid, lid FROM contacts
           WHERE LOWER(TRIM(COALESCE(name, ''))) = LOWER(?)
              OR LOWER(TRIM(COALESCE(notify, ''))) = LOWER(?)
              OR LOWER(TRIM(COALESCE(verified_name, ''))) = LOWER(?)`
        )
        .all(entry, entry, entry) as Array<{ jid: string; lid: string | null }>;
      for (const row of contactMatches) {
        if (row.jid) expandLinked(row.jid);
        if (row.lid) expandLinked(row.lid);
      }
    }

    return allowed;
  }

  listChats(options: {
    query?: string;
    onlyGroups?: boolean;
    onlyUnread?: boolean;
    includeArchived?: boolean;
    allowedJids?: Set<string> | null;
    limit?: number;
    offset?: number;
  }): StoredChat[] {
    if (options.allowedJids !== undefined && options.allowedJids !== null && options.allowedJids.size === 0) {
      return [];
    }

    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.allowedJids && options.allowedJids.size > 0) {
      const list = Array.from(options.allowedJids);
      where.push(`c.jid IN (${list.map(() => "?").join(", ")})`);
      params.push(...list);
    }
    if (!options.includeArchived) {
      where.push("c.archived = 0");
    }
    if (options.onlyGroups) {
      where.push("c.is_group = 1");
    }
    if (options.onlyUnread) {
      where.push("c.unread_count > 0");
    }
    if (options.query?.trim()) {
      const pattern = `%${options.query.trim()}%`;
      where.push(
        "(c.jid LIKE ? OR c.name LIKE ? OR ct.name LIKE ? OR ct.notify LIKE ? OR ct.phone LIKE ?)"
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const offset = Math.max(options.offset ?? 0, 0);
    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const rows = this.db
      .prepare(
        `SELECT
           c.jid,
           c.name,
           c.is_group,
           c.unread_count,
           c.archived,
           c.pinned,
           MAX(
             c.last_message_timestamp,
             COALESCE((
               SELECT MAX(m.timestamp)
               FROM messages m
               WHERE m.chat_jid = c.jid
                 AND m.message_type NOT IN ('protocolMessage', 'unknown')
             ), 0)
           ) AS last_message_timestamp,
           COALESCE(
             (
               SELECT COALESCE(
                 m.text,
                 m.caption,
                 CASE m.message_type
                   WHEN 'imageMessage' THEN '[image]'
                   WHEN 'videoMessage' THEN '[video]'
                   WHEN 'audioMessage' THEN '[audio]'
                   WHEN 'stickerMessage' THEN '[sticker]'
                   WHEN 'documentMessage' THEN COALESCE('[document: ' || m.media_filename || ']', '[document]')
                   ELSE '[' || m.message_type || ']'
                 END
               )
               FROM messages m
               WHERE m.chat_jid = c.jid
                 AND m.message_type NOT IN ('protocolMessage', 'unknown')
               ORDER BY m.timestamp DESC
               LIMIT 1
             ),
             c.last_message_preview
           ) AS last_message_preview,
           COALESCE(c.name, ct.name, ct.notify, ct.verified_name, ct2.name, ct2.notify) AS resolved_name
         FROM chats c
         LEFT JOIN contacts ct ON ct.jid = c.jid
         LEFT JOIN lid_mappings lm ON lm.lid = c.jid
         LEFT JOIN contacts ct2 ON ct2.jid = lm.pn
         ${whereClause}
         ORDER BY c.pinned DESC, last_message_timestamp DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    return rows.map((r) => this.mapChatRow(r));
  }

  getChat(chatJid: string): StoredChat | null {
    const jid = this.resolveChatJid(chatJid);
    const row = this.db
      .prepare(
        `SELECT
           c.*,
           COALESCE(c.name, ct.name, ct.notify, ct.verified_name, ct2.name, ct2.notify) AS resolved_name
         FROM chats c
         LEFT JOIN contacts ct ON ct.jid = c.jid
         LEFT JOIN lid_mappings lm ON lm.lid = c.jid
         LEFT JOIN contacts ct2 ON ct2.jid = lm.pn
         WHERE c.jid = ?
         LIMIT 1`
      )
      .get(jid) as Record<string, unknown> | undefined;

    return row ? this.mapChatRow(row) : null;
  }

  listMessages(options: {
    chatJid: string;
    limit?: number;
    beforeTimestamp?: number;
    afterTimestamp?: number;
  }): StoredMessage[] {
    const jid = this.resolveChatJid(options.chatJid);
    const where: string[] = ["m.chat_jid = ?"];
    const params: Array<string | number> = [jid];

    if (options.beforeTimestamp !== undefined) {
      where.push("m.timestamp < ?");
      params.push(options.beforeTimestamp);
    }
    if (options.afterTimestamp !== undefined) {
      where.push("m.timestamp > ?");
      params.push(options.afterTimestamp);
    }

    const limit = Math.min(Math.max(options.limit ?? 30, 1), 200);

    const rows = this.db
      .prepare(
        `SELECT
           m.*,
           COALESCE(ct.name, ct.notify, m.sender_name) AS resolved_sender_name
         FROM messages m
         LEFT JOIN contacts ct ON ct.jid = m.sender_jid
         WHERE ${where.join(" AND ")}
         ORDER BY m.timestamp DESC
         LIMIT ?`
      )
      .all(...params, limit) as Record<string, unknown>[];

    return rows.reverse().map((r) => this.mapMessageRow(r));
  }

  searchMessages(options: {
    query: string;
    chatJid?: string;
    fromMe?: boolean;
    afterTimestamp?: number;
    beforeTimestamp?: number;
    allowedJids?: Set<string> | null;
    limit?: number;
  }): StoredMessage[] {
    if (options.allowedJids !== undefined && options.allowedJids !== null && options.allowedJids.size === 0) {
      return [];
    }

    const where: string[] = [];
    const params: Array<string | number> = [];

    const pattern = `%${options.query.trim()}%`;
    where.push("(m.text LIKE ? OR m.caption LIKE ? OR m.media_filename LIKE ?)");
    params.push(pattern, pattern, pattern);

    if (options.allowedJids && options.allowedJids.size > 0) {
      const list = Array.from(options.allowedJids);
      where.push(`m.chat_jid IN (${list.map(() => "?").join(", ")})`);
      params.push(...list);
    }

    if (options.chatJid?.trim()) {
      where.push("m.chat_jid = ?");
      params.push(this.resolveChatJid(options.chatJid));
    }
    if (options.fromMe !== undefined) {
      where.push("m.from_me = ?");
      params.push(options.fromMe ? 1 : 0);
    }
    if (options.afterTimestamp !== undefined) {
      where.push("m.timestamp >= ?");
      params.push(options.afterTimestamp);
    }
    if (options.beforeTimestamp !== undefined) {
      where.push("m.timestamp <= ?");
      params.push(options.beforeTimestamp);
    }

    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);

    const rows = this.db
      .prepare(
        `SELECT
           m.*,
           COALESCE(ct.name, ct.notify, m.sender_name) AS resolved_sender_name
         FROM messages m
         LEFT JOIN contacts ct ON ct.jid = m.sender_jid
         WHERE ${where.join(" AND ")}
         ORDER BY m.timestamp DESC
         LIMIT ?`
      )
      .all(...params, limit) as Record<string, unknown>[];

    return rows.map((r) => this.mapMessageRow(r));
  }

  getRawMessage(
    messageId: string,
    chatJid?: string
  ): { chatJid: string; message: StoredMessage; raw: WAMessage | null } | null {
    const row = chatJid
      ? (this.db
          .prepare(
            `SELECT m.*, COALESCE(ct.name, ct.notify, m.sender_name) AS resolved_sender_name
             FROM messages m
             LEFT JOIN contacts ct ON ct.jid = m.sender_jid
             WHERE m.chat_jid = ? AND m.id = ?
             LIMIT 1`
          )
          .get(this.resolveChatJid(chatJid), messageId) as Record<string, unknown> | undefined)
      : (this.db
          .prepare(
            `SELECT m.*, COALESCE(ct.name, ct.notify, m.sender_name) AS resolved_sender_name
             FROM messages m
             LEFT JOIN contacts ct ON ct.jid = m.sender_jid
             WHERE m.id = ?
             LIMIT 1`
          )
          .get(messageId) as Record<string, unknown> | undefined);

    if (!row) return null;
    let raw: WAMessage | null = null;
    if (typeof row.raw_json === "string" && row.raw_json) {
      try {
        raw = deserializeWAMessage(row.raw_json);
      } catch {
        raw = null;
      }
    }
    return {
      chatJid: String(row.chat_jid),
      message: this.mapMessageRow(row),
      raw,
    };
  }

  getMessageContext(
    messageId: string,
    chatJid?: string,
    beforeCount = 5,
    afterCount = 5
  ): { target: StoredMessage; before: StoredMessage[]; after: StoredMessage[] } | null {
    const found = this.getRawMessage(messageId, chatJid);
    if (!found) return null;

    const target = found.message;
    const clampedBefore = Math.min(Math.max(beforeCount, 0), 50);
    const clampedAfter = Math.min(Math.max(afterCount, 0), 50);

    const beforeRows = this.db
      .prepare(
        `SELECT m.*, COALESCE(ct.name, ct.notify, m.sender_name) AS resolved_sender_name
         FROM messages m
         LEFT JOIN contacts ct ON ct.jid = m.sender_jid
         WHERE m.chat_jid = ? AND (m.timestamp < ? OR (m.timestamp = ? AND m.id != ?))
         ORDER BY m.timestamp DESC
         LIMIT ?`
      )
      .all(target.chatJid, target.timestamp, target.timestamp, target.id, clampedBefore) as Record<
      string,
      unknown
    >[];

    const afterRows = this.db
      .prepare(
        `SELECT m.*, COALESCE(ct.name, ct.notify, m.sender_name) AS resolved_sender_name
         FROM messages m
         LEFT JOIN contacts ct ON ct.jid = m.sender_jid
         WHERE m.chat_jid = ? AND (m.timestamp > ? OR (m.timestamp = ? AND m.id != ?))
         ORDER BY m.timestamp ASC
         LIMIT ?`
      )
      .all(target.chatJid, target.timestamp, target.timestamp, target.id, clampedAfter) as Record<
      string,
      unknown
    >[];

    return {
      target,
      before: beforeRows.reverse().map((r) => this.mapMessageRow(r)),
      after: afterRows.map((r) => this.mapMessageRow(r)),
    };
  }

  searchContacts(query: string, limit = 25, allowedJids?: Set<string> | null): StoredContact[] {
    if (allowedJids !== undefined && allowedJids !== null && allowedJids.size === 0) {
      return [];
    }

    const trimmed = query.trim();
    const clamped = Math.min(Math.max(limit, 1), 100);
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (allowedJids && allowedJids.size > 0) {
      const list = Array.from(allowedJids);
      const placeholders = list.map(() => "?").join(", ");
      where.push(`(jid IN (${placeholders}) OR lid IN (${placeholders}))`);
      params.push(...list, ...list);
    }

    if (trimmed) {
      const pattern = `%${trimmed}%`;
      where.push("(jid LIKE ? OR phone LIKE ? OR name LIKE ? OR notify LIKE ? OR verified_name LIKE ?)");
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT jid, lid, phone, name, notify, verified_name
         FROM contacts
         ${whereClause}
         ORDER BY COALESCE(name, notify, phone, jid) ASC
         LIMIT ?`
      )
      .all(...params, clamped) as Record<string, unknown>[];

    return rows.map((r) => ({
      jid: String(r.jid),
      lid: (r.lid as string | null) ?? null,
      phone: (r.phone as string | null) ?? null,
      name: (r.name as string | null) ?? null,
      notify: (r.notify as string | null) ?? null,
      verifiedName: (r.verified_name as string | null) ?? null,
    }));
  }

  getStats(): StoreStats {
    const chats = (this.db.prepare("SELECT COUNT(*) AS c FROM chats").get() as { c: number }).c;
    const contacts = (
      this.db.prepare("SELECT COUNT(*) AS c FROM contacts").get() as { c: number }
    ).c;
    const messages = (
      this.db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }
    ).c;
    return { chats, contacts, messages };
  }
}
