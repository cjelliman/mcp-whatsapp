# WhatsApp MCP Server (`whatsapp-mcp`)

A local Model Context Protocol (MCP) server for your personal WhatsApp account, built with TypeScript, `@modelcontextprotocol/sdk`, `@whiskeysockets/baileys`, and Node.js built-in SQLite (`node:sqlite`).

## Features

- **No Meta Business account required**: Connects as a WhatsApp Linked Device via QR code or phone-number pairing code.
- **Local-first & private**: Session credentials and your synced SQLite message database are stored outside iCloud Drive in `~/.local/share/whatsapp-mcp` by default (configurable via `WHATSAPP_MCP_DATA_DIR`).
- **Read + Send MCP tools**:
  - `get_connection_status` — Check connection status, account identity, and local sync counts.
  - `list_chats` — List 1:1 and group chats (filter by name, unread, or groups only).
  - `get_chat` — Inspect chat metadata plus live group description and participants.
  - `list_messages` — Read messages in a chat with timestamp pagination.
  - `search_messages` — Search across synced messages by keyword, chat, sender, and date range.
  - `get_message_context` — Fetch surrounding messages before/after a message ID.
  - `search_contacts` — Search synced contacts by name, phone number, or JID.
  - `send_message` — Send a text message (optionally quoting/replying to a message ID).
  - `send_media` — Send a local image, video, audio/voice note, or document file.
  - `download_media` — Download media from a synced message to a local file.
  - `mark_chat_read` — Mark recent or specific messages in a chat as read.

## First-Time Setup (Pair Your WhatsApp Account)

Run the one-time interactive login helper in your terminal to link your phone:

```bash
cd "/Users/chrisjelliman/Library/Mobile Documents/com~apple~CloudDocs/AntiGravity/MCP/whatsapp-mcp"
npm run login
```

Scan the QR code in WhatsApp on your phone (**Settings → Linked Devices → Link a Device**). Wait a few seconds for initial history sync to settle, then press `Ctrl+C`.

### Alternative: Link with Phone Number (No QR Scan)

```bash
npm run login -- --phone 15551234567
```

Use your full phone number with country code (digits only, no `+`).

### Resetting / Re-linking

If you unlink the device from your phone or want to switch accounts:

```bash
npm run login -- --reset
```

## Development

```bash
npm run build       # Compile TypeScript -> dist/
npm run typecheck   # Type-check without emitting
npm start           # Run the stdio MCP server directly
```

## Storage & Configuration

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `WHATSAPP_MCP_DATA_DIR` | `~/.local/share/whatsapp-mcp` | Local directory for `auth/` credentials, `whatsapp.db` SQLite store, and `downloads/` |
| `WHATSAPP_MCP_ENABLE_SEND` | `false` | Set to `true` to enable `send_message` and `send_media` tools |
| `WHATSAPP_MCP_STRICT_READONLY` | `false` | Set to `true` to expose only the 7 pure read/search tools (disables send, `download_media`, and `mark_chat_read`) |
| `WHATSAPP_MCP_ALLOWLIST_ENABLED` | auto (`true` if file/env set) | Enforce the contact/chat allowlist across all MCP tools (fail-closed when empty) |
| `WHATSAPP_MCP_ALLOWLIST_FILE` | `~/.local/share/whatsapp-mcp/allowed_contacts.json` | JSON file listing allowed contact names, phone numbers, or JIDs (hot-reloaded on every call) |
| `WHATSAPP_MCP_ALLOWED_CONTACTS` | *(unset)* | Optional comma-separated list of allowed contact names, phone numbers, or JIDs |
| `WHATSAPP_MCP_AUTH_TOKEN` | *(required for HTTP)* | Bearer token (min 32 chars) required in `Authorization: Bearer <token>` for Streamable HTTP mode (`npm run start:http`) |
| `WHATSAPP_MCP_HOST` / `WHATSAPP_MCP_PORT` | `127.0.0.1` / `3456` | Bind address and port for Streamable HTTP mode |

### Running Remotely on Google Cloud (Streamable HTTP)

See [DEPLOY_GCP.md](./DEPLOY_GCP.md) for the full hardened Google Cloud Compute Engine deployment guide (Docker, Secret Manager, IAP SSH, Cloudflare Tunnel / Caddy TLS, and connecting Grok + Antigravity).

### Contact Allowlist (`allowed_contacts.json`)

To reduce indirect prompt-injection risk, enable the allowlist and add only trusted contacts or groups to `~/.local/share/whatsapp-mcp/allowed_contacts.json` (see `allowed_contacts.example.json`):

```json
{
  "contacts": [
    "Gwyn",
    "+447525370997",
    "120363000000000000@g.us"
  ]
}
```

Changes take effect immediately without restarting the MCP server. There is intentionally no MCP tool to modify this file so an AI cannot add untrusted senders to its own allowlist.

> **Note:** Keep `WHATSAPP_MCP_DATA_DIR` on local disk (not inside iCloud Drive or Dropbox) to avoid SQLite sync conflicts and keep WhatsApp session keys local to your Mac.
