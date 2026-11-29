import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assertJidAllowed, loadAllowlistState } from "./allowlist.js";
import type { AppConfig } from "./config.js";
import { logStderr } from "./config.js";
import type { WhatsAppStore } from "./store.js";
import type { WhatsAppClient } from "./whatsapp.js";

export interface McpServerFlags {
  enableSendTools: boolean;
  strictReadOnly: boolean;
}

export function getMcpServerFlags(): McpServerFlags {
  const strictReadOnly = process.env.WHATSAPP_MCP_STRICT_READONLY === "true";
  const enableSendTools =
    !strictReadOnly && process.env.WHATSAPP_MCP_ENABLE_SEND === "true";
  return { enableSendTools, strictReadOnly };
}

function parseTimestamp(value?: string | number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error(
      `Invalid timestamp "${value}". Use an ISO-8601 date string (e.g. "2026-01-15T10:00:00Z") or Unix seconds.`
    );
  }
  return Math.floor(ms / 1000);
}

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

async function withAudit<T>(
  toolName: string,
  fn: () => Promise<T>
): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    const isErr =
      typeof result === "object" &&
      result !== null &&
      "isError" in result &&
      Boolean((result as { isError?: unknown }).isError);
    logStderr(
      "INFO",
      `[AUDIT] tool=${toolName} status=${isErr ? "error" : "ok"} duration_ms=${Date.now() - start}`
    );
    return result;
  } catch (err) {
    logStderr(
      "WARN",
      `[AUDIT] tool=${toolName} status=exception duration_ms=${Date.now() - start}`
    );
    throw err;
  }
}

export function createWhatsAppMcpServer(
  config: AppConfig,
  store: WhatsAppStore,
  wa: WhatsAppClient,
  flags: McpServerFlags = getMcpServerFlags()
): McpServer {
  const server = new McpServer({
    name: "whatsapp-mcp",
    version: "1.1.0",
  });

  server.registerTool(
    "get_connection_status",
    {
      title: "Get WhatsApp Connection Status",
      description:
        "Check whether the WhatsApp client is paired and connected, view the logged-in account details, allowlist status, and synced counts.",
      annotations: {
        readOnlyHint: true,
      },
    },
    async () =>
      withAudit("get_connection_status", async () => {
        const status = wa.getStatus();
        const allowlist = loadAllowlistState(config, store);
        return jsonResult({
          ...status,
          sendToolsEnabled: flags.enableSendTools,
          strictReadOnly: flags.strictReadOnly,
          allowlist: {
            enabled: allowlist.enabled,
            filePath: allowlist.filePath,
            fileExists: allowlist.fileExists,
            configuredEntriesCount: allowlist.entries.length,
            resolvedJidsCount: allowlist.allowedJids
              ? allowlist.allowedJids.size
              : null,
            parseError: allowlist.parseError,
          },
          hint: !status.authenticated
            ? "Run `npm run login` inside the whatsapp-mcp directory to pair your WhatsApp account via QR code or pairing code."
            : allowlist.enabled && allowlist.entries.length === 0
              ? `Allowlist is enabled (fail-closed) with 0 contacts. Add contact names, phone numbers, or JIDs to ${allowlist.filePath}.`
              : undefined,
        });
      })
  );

  server.registerTool(
    "list_chats",
    {
      title: "List WhatsApp Chats",
      description:
        "List synced WhatsApp chats (1:1 conversations and groups) ordered by most recent activity. Filtered by the contact allowlist when enabled.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            "Optional filter matching chat name, contact name, phone number, or JID."
          ),
        only_groups: z
          .boolean()
          .optional()
          .describe("When true, return only group chats."),
        only_unread: z
          .boolean()
          .optional()
          .describe("When true, return only chats with unread messages."),
        include_archived: z
          .boolean()
          .optional()
          .describe(
            "When true, include archived chats (default false, matching WhatsApp's main chat list)."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of chats to return (default 20, max 100)."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Pagination offset (default 0)."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) =>
      withAudit("list_chats", async () => {
        try {
          const allowlist = loadAllowlistState(config, store);
          if (allowlist.enabled && allowlist.parseError) {
            return errorResult(allowlist.parseError);
          }
          const chats = store.listChats({
            query: args.query,
            onlyGroups: args.only_groups,
            onlyUnread: args.only_unread,
            includeArchived: args.include_archived,
            allowedJids: allowlist.allowedJids,
            limit: args.limit,
            offset: args.offset,
          });
          return jsonResult({
            allowlistEnabled: allowlist.enabled,
            count: chats.length,
            chats,
          });
        } catch (err) {
          return errorResult(err);
        }
      })
  );

  server.registerTool(
    "get_chat",
    {
      title: "Get WhatsApp Chat Details",
      description:
        "Get detailed metadata for a specific chat by JID, phone number, or exact name. For group chats, also fetches live group description and participants when connected.",
      inputSchema: {
        chat: z
          .string()
          .describe(
            "Chat JID (e.g. 15551234567@s.whatsapp.net or 120363...@g.us), phone number with country code, or exact chat/contact name."
          ),
        include_group_metadata: z
          .boolean()
          .optional()
          .describe(
            "Fetch live group subject, description, and participant list for group chats (default true)."
          ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) =>
      withAudit("get_chat", async () => {
        try {
          const allowlist = loadAllowlistState(config, store);
          const resolvedJid = store.resolveChatJid(args.chat);
          assertJidAllowed(resolvedJid, allowlist);

          const chat = store.getChat(resolvedJid);
          let groupMetadata = null;
          const shouldFetchGroup = args.include_group_metadata ?? true;
          if (
            shouldFetchGroup &&
            (chat?.isGroup || resolvedJid.endsWith("@g.us"))
          ) {
            try {
              const meta = await wa.getGroupMetadata(chat?.jid ?? resolvedJid);
              if (meta) {
                groupMetadata = {
                  id: meta.id,
                  subject: meta.subject,
                  description: meta.desc ?? null,
                  owner: meta.owner ?? null,
                  size: meta.size ?? meta.participants.length,
                  participants: meta.participants.map((p) => ({
                    id: p.id,
                    phoneNumber: p.phoneNumber ?? null,
                    admin: p.admin ?? null,
                  })),
                };
              }
            } catch (err) {
              logStderr("WARN", `Group metadata lookup skipped: ${String(err)}`);
            }
          }
          return jsonResult({ chat, groupMetadata });
        } catch (err) {
          return errorResult(err);
        }
      })
  );

  server.registerTool(
    "list_messages",
    {
      title: "List Messages in a Chat",
      description:
        "List messages in a specific WhatsApp chat in chronological order, with optional time range filtering.",
      inputSchema: {
        chat: z
          .string()
          .describe(
            "Chat JID, phone number with country code, or exact chat/contact name."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Maximum number of messages to return (default 30, max 200)."
          ),
        before: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            "Only return messages before this ISO-8601 date or Unix timestamp (seconds)."
          ),
        after: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            "Only return messages after this ISO-8601 date or Unix timestamp (seconds)."
          ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) =>
      withAudit("list_messages", async () => {
        try {
          const allowlist = loadAllowlistState(config, store);
          const resolvedJid = store.resolveChatJid(args.chat);
          assertJidAllowed(resolvedJid, allowlist);

          const messages = store.listMessages({
            chatJid: resolvedJid,
            limit: args.limit,
            beforeTimestamp: parseTimestamp(args.before),
            afterTimestamp: parseTimestamp(args.after),
          });
          return jsonResult({ count: messages.length, messages });
        } catch (err) {
          return errorResult(err);
        }
      })
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search WhatsApp Messages",
      description:
        "Search synced WhatsApp messages by keyword across allowed chats or within a single allowed chat, with optional sender and date range filters.",
      inputSchema: {
        query: z.string().min(1).describe("Text keyword or phrase to search for."),
        chat: z
          .string()
          .optional()
          .describe(
            "Optional chat JID, phone number, or exact name to restrict the search."
          ),
        from_me: z
          .boolean()
          .optional()
          .describe(
            "Filter to only messages sent by you (true) or received from others (false)."
          ),
        after: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            "Only return messages on or after this ISO-8601 date or Unix timestamp (seconds)."
          ),
        before: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            "Only return messages on or before this ISO-8601 date or Unix timestamp (seconds)."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of matching messages (default 25, max 100)."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) =>
      withAudit("search_messages", async () => {
        try {
          const allowlist = loadAllowlistState(config, store);
          if (allowlist.enabled && allowlist.parseError) {
            return errorResult(allowlist.parseError);
          }

          let resolvedChatJid: string | undefined;
          if (args.chat?.trim()) {
            resolvedChatJid = store.resolveChatJid(args.chat);
            assertJidAllowed(resolvedChatJid, allowlist);
          }

          const messages = store.searchMessages({
            query: args.query,
            chatJid: resolvedChatJid,
            fromMe: args.from_me,
            afterTimestamp: parseTimestamp(args.after),
            beforeTimestamp: parseTimestamp(args.before),
            allowedJids: allowlist.allowedJids,
            limit: args.limit,
          });
          return jsonResult({
            allowlistEnabled: allowlist.enabled,
            count: messages.length,
            messages,
          });
        } catch (err) {
          return errorResult(err);
        }
      })
  );

  server.registerTool(
    "get_message_context",
    {
      title: "Get Context Around a Message",
      description:
        "Fetch messages immediately before and after a specific message ID to understand full conversational context.",
      inputSchema: {
        message_id: z.string().min(1).describe("The target message ID."),
        chat: z
          .string()
          .optional()
          .describe("Optional chat JID or phone number (recommended if known)."),
        before_count: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe("Number of preceding messages to fetch (default 5)."),
        after_count: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe("Number of following messages to fetch (default 5)."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) =>
      withAudit("get_message_context", async () => {
        try {
          const allowlist = loadAllowlistState(config, store);
          if (args.chat?.trim()) {
            assertJidAllowed(store.resolveChatJid(args.chat), allowlist);
          }

          const found = store.getRawMessage(args.message_id, args.chat);
          if (!found) {
            return errorResult(
              `Message "${args.message_id}" not found in local store.`
            );
          }
          assertJidAllowed(found.chatJid, allowlist);

          const context = store.getMessageContext(
            args.message_id,
            found.chatJid,
            args.before_count ?? 5,
            args.after_count ?? 5
          );
          if (!context) {
            return errorResult(
              `Message "${args.message_id}" not found in local store.`
            );
          }
          return jsonResult(context);
        } catch (err) {
          return errorResult(err);
        }
      })
  );

  server.registerTool(
    "search_contacts",
    {
      title: "Search WhatsApp Contacts",
      description:
        "Search synced WhatsApp contacts by name, push name, phone number, or JID. Filtered by the contact allowlist when enabled.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Name, phone number, or JID substring to filter contacts."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of contacts to return (default 25, max 100)."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) =>
      withAudit("search_contacts", async () => {
        try {
          const allowlist = loadAllowlistState(config, store);
          if (allowlist.enabled && allowlist.parseError) {
            return errorResult(allowlist.parseError);
          }
          const contacts = store.searchContacts(
            args.query ?? "",
            args.limit ?? 25,
            allowlist.allowedJids
          );
          return jsonResult({
            allowlistEnabled: allowlist.enabled,
            count: contacts.length,
            contacts,
          });
        } catch (err) {
          return errorResult(err);
        }
      })
  );

  if (flags.enableSendTools) {
    server.registerTool(
      "send_message",
      {
        title: "Send WhatsApp Text Message",
        description:
          "Send a text message to an allowed WhatsApp phone number, contact, or group chat, optionally replying to a specific message ID.",
        inputSchema: {
          recipient: z
            .string()
            .min(1)
            .describe(
              "Recipient phone number with country code (e.g. '15551234567' or '+15551234567'), chat/group JID (e.g. '120363...@g.us'), or exact saved contact/chat name."
            ),
          message: z
            .string()
            .min(1)
            .describe("Text content of the message to send."),
          reply_to_message_id: z
            .string()
            .optional()
            .describe(
              "Optional message ID in the same chat to quote/reply to."
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
        },
      },
      async (args) =>
        withAudit("send_message", async () => {
          try {
            const allowlist = loadAllowlistState(config, store);
            const resolvedJid = store.resolveChatJid(args.recipient);
            assertJidAllowed(resolvedJid, allowlist);

            const result = await wa.sendTextMessage(
              resolvedJid,
              args.message,
              args.reply_to_message_id
            );
            return jsonResult({ sent: true, ...result });
          } catch (err) {
            return errorResult(err);
          }
        })
    );

    server.registerTool(
      "send_media",
      {
        title: "Send WhatsApp Media or File",
        description:
          "Send a local image, video, audio file, voice note, or document to an allowed WhatsApp contact or group.",
        inputSchema: {
          recipient: z
            .string()
            .min(1)
            .describe(
              "Recipient phone number with country code, chat/group JID, or exact contact/chat name."
            ),
          file_path: z
            .string()
            .min(1)
            .describe("Absolute path to the local file to send."),
          caption: z
            .string()
            .optional()
            .describe("Optional caption for images, videos, or documents."),
          media_type: z
            .enum(["auto", "image", "video", "audio", "document"])
            .optional()
            .describe(
              "How to send the file (default 'auto', inferred from file extension)."
            ),
          filename: z
            .string()
            .optional()
            .describe("Optional display filename when sending as a document."),
          ptt: z
            .boolean()
            .optional()
            .describe(
              "When sending audio, send as a WhatsApp voice note (push-to-talk) if true."
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
        },
      },
      async (args) =>
        withAudit("send_media", async () => {
          try {
            const allowlist = loadAllowlistState(config, store);
            const resolvedJid = store.resolveChatJid(args.recipient);
            assertJidAllowed(resolvedJid, allowlist);

            const result = await wa.sendMediaMessage({
              recipient: resolvedJid,
              filePath: args.file_path,
              caption: args.caption,
              mediaType: args.media_type,
              filename: args.filename,
              ptt: args.ptt,
            });
            return jsonResult({ sent: true, ...result });
          } catch (err) {
            return errorResult(err);
          }
        })
    );
  }

  if (!flags.strictReadOnly) {
    server.registerTool(
      "download_media",
      {
        title: "Download Media from a WhatsApp Message",
        description:
          "Download media (image, video, audio, sticker, or document) attached to a synced WhatsApp message from an allowed chat to a local file.",
        inputSchema: {
          message_id: z
            .string()
            .min(1)
            .describe("ID of the message containing media."),
          chat: z
            .string()
            .optional()
            .describe("Optional chat JID or phone number to narrow lookup."),
          output_path: z
            .string()
            .optional()
            .describe(
              "Optional local destination file path. Defaults to the server's downloads directory."
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
        },
      },
      async (args) =>
        withAudit("download_media", async () => {
          try {
            const allowlist = loadAllowlistState(config, store);
            if (args.chat?.trim()) {
              assertJidAllowed(store.resolveChatJid(args.chat), allowlist);
            }
            const found = store.getRawMessage(args.message_id, args.chat);
            if (!found) {
              return errorResult(
                `Message "${args.message_id}" not found in local store.`
              );
            }
            assertJidAllowed(found.chatJid, allowlist);

            const result = await wa.downloadMedia({
              messageId: args.message_id,
              chatJid: found.chatJid,
              outputPath: args.output_path,
            });
            return jsonResult({ downloaded: true, ...result });
          } catch (err) {
            return errorResult(err);
          }
        })
    );

    server.registerTool(
      "mark_chat_read",
      {
        title: "Mark WhatsApp Chat Messages as Read",
        description:
          "Send read receipts for recent unread messages (or specific message IDs) in an allowed chat.",
        inputSchema: {
          chat: z
            .string()
            .min(1)
            .describe(
              "Chat JID, phone number with country code, or exact chat/contact name."
            ),
          message_ids: z
            .array(z.string())
            .optional()
            .describe(
              "Optional specific message IDs to mark as read. If omitted, marks recent incoming messages."
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args) =>
        withAudit("mark_chat_read", async () => {
          try {
            const allowlist = loadAllowlistState(config, store);
            const resolvedJid = store.resolveChatJid(args.chat);
            assertJidAllowed(resolvedJid, allowlist);

            const result = await wa.markChatRead(resolvedJid, args.message_ids);
            return jsonResult(result);
          } catch (err) {
            return errorResult(err);
          }
        })
    );
  }

  return server;
}
