# MCP Servers

Personal Model Context Protocol (MCP) servers.

## Included Servers
- [`whatsapp-mcp/`](./whatsapp-mcp/) — Personal WhatsApp MCP server (Baileys + Node 24 SQLite) with Streamable HTTP, Bearer token auth, rate limiting, strict read-only mode, and contact allowlisting.

---

## Deploying to Hostinger VPS (Docker Manager + Cloudflare Tunnel)

This repository includes a root [`docker-compose.yml`](./docker-compose.yml) designed for **Hostinger Docker Manager** with **Cloudflare Tunnel** (`cloudflared`) — requiring **zero open inbound ports** on your VPS.

### 1. Create a Cloudflare Tunnel
1. In **Cloudflare Zero Trust → Networks → Tunnels**, click **Create a tunnel** (Cloudflared).
2. Copy the **Tunnel Token**.
3. Under **Public Hostname**, add your hostname (e.g. `wa-mcp.yourdomain.com`) with:
   - **Type:** `HTTP`
   - **URL:** `whatsapp-mcp:3456`

### 2. Deploy in Hostinger Docker Manager
1. Open **Hostinger hPanel → VPS → Docker Manager → Compose**.
2. Deploy from this GitHub repository (`docker-compose.yml`).
3. Set these **Environment Variables** in Docker Manager:
   - `WHATSAPP_MCP_AUTH_TOKEN` — generate locally with `openssl rand -hex 32`
   - `CLOUDFLARE_TUNNEL_TOKEN` — your Cloudflare Tunnel token from Step 1
   - `WHATSAPP_MCP_ALLOWED_CONTACTS` — comma-separated trusted contacts (e.g. `Gwyn`)
   - `WHATSAPP_MCP_STRICT_READONLY` — `true`
   - `WHATSAPP_MCP_ENABLE_SEND` — `false`
   - `WHATSAPP_MCP_ALLOWLIST_ENABLED` — `true`
4. Click **Deploy**.

### 3. Pair WhatsApp
1. In Hostinger Docker Manager, open **`whatsapp-mcp` → Terminal / Console** and run:
   ```bash
   node --no-warnings=ExperimentalWarning dist/login.js
   ```
2. Scan the QR code from WhatsApp on your phone (**Settings → Linked Devices → Link a Device**).
3. Wait a few seconds for initial sync to settle, press `Ctrl+C`, then **Restart** the `whatsapp-mcp` container in Docker Manager.

### 4. Connect Grok or Antigravity
- **Server URL:** `https://wa-mcp.yourdomain.com/mcp`
- **Header:** `Authorization: Bearer <WHATSAPP_MCP_AUTH_TOKEN>`
