# Deploying `whatsapp-mcp` Securely on Google Cloud

Because Baileys maintains a persistent WhatsApp WebSocket and local SQLite + Signal session state, the cleanest, most reliable, and lowest-cost GCP setup is a **single Compute Engine VM** running the hardened Docker container behind either **Cloudflare Tunnel** (zero open ports) or **Caddy** (automatic TLS 1.3).

---

## 1. Create a Hardened Compute Engine VM

Create a small Debian VM with **no public SSH** (we'll use GCP Identity-Aware Proxy for SSH):

```bash
export PROJECT_ID="your-gcp-project-id"
export ZONE="europe-west2-a"   # or us-central1-a (Always Free e2-micro eligible)

gcloud config set project "$PROJECT_ID"

gcloud compute instances create whatsapp-mcp-vm \
  --zone="$ZONE" \
  --machine-type=e2-small \
  --image-family=debian-12 \
  --image-project=debian-cloud \
  --boot-disk-size=20GB \
  --boot-disk-type=pd-balanced \
  --shielded-secure-boot \
  --shielded-vtpm \
  --shielded-integrity-monitoring \
  --scopes=https://www.googleapis.com/auth/cloud-platform
```

> **Firewall tip:** Ensure port `22` is **not** open to `0.0.0.0/0`. Use IAP SSH instead:
> ```bash
> gcloud compute ssh whatsapp-mcp-vm --zone="$ZONE" --tunnel-through-iap
> ```

---

## 2. Store Your Bearer Token in GCP Secret Manager

Generate a strong 64-character random token and store it in Secret Manager:

```bash
TOKEN=$(openssl rand -hex 32)
printf "%s" "$TOKEN" | gcloud secrets create whatsapp-mcp-auth-token --data-file=-
echo "Save this token in your password manager (needed for Grok / Antigravity):"
echo "$TOKEN"
```

---

## 3. Install Docker & Deploy on the VM

Copy the `whatsapp-mcp` project (excluding `node_modules`) and your already-paired local WhatsApp `auth/` + `allowed_contacts.json` to the VM:

> **Important:** Stop running the local `stdio` `whatsapp-mcp` server on your Mac before starting it on GCP, so two instances don't fight over the same Linked Device session.

```bash
# On your Mac: package source files cleanly
cd "/Users/chrisjelliman/Library/Mobile Documents/com~apple~CloudDocs/AntiGravity/MCP"
tar --exclude='whatsapp-mcp/node_modules' --exclude='whatsapp-mcp/dist' -czf /tmp/whatsapp-mcp.tar.gz whatsapp-mcp

gcloud compute scp /tmp/whatsapp-mcp.tar.gz whatsapp-mcp-vm:~/ --zone="$ZONE" --tunnel-through-iap
rm /tmp/whatsapp-mcp.tar.gz

# Copy your paired auth & allowlist into a temporary archive
tar -C ~/.local/share/whatsapp-mcp -czf /tmp/whatsapp-data.tar.gz auth allowed_contacts.json
gcloud compute scp /tmp/whatsapp-data.tar.gz whatsapp-mcp-vm:~/ --zone="$ZONE" --tunnel-through-iap
rm /tmp/whatsapp-data.tar.gz
```

Now SSH into the VM via IAP and start the hardened container:

```bash
gcloud compute ssh whatsapp-mcp-vm --zone="$ZONE" --tunnel-through-iap

# Inside the VM:
sudo apt-get update && sudo apt-get install -y docker.io docker-compose-plugin unattended-upgrades
sudo usermod -aG docker "$USER"
# Log out and back in once so docker group applies, or prefix docker commands with sudo.

mkdir -p ~/app && tar -xzf ~/whatsapp-mcp.tar.gz -C ~/app && rm ~/whatsapp-mcp.tar.gz
cd ~/app/whatsapp-mcp

mkdir -p data && chmod 700 data
tar -xzf ~/whatsapp-data.tar.gz -C data && rm ~/whatsapp-data.tar.gz
# Container runs as uid 1000 (`node`)
sudo chown -R 1000:1000 data

# Pull Bearer token from Secret Manager into .env (0600)
TOKEN=$(gcloud secrets versions access latest --secret=whatsapp-mcp-auth-token)
cat > .env <<EOF
WHATSAPP_MCP_AUTH_TOKEN=${TOKEN}
WHATSAPP_MCP_ENABLE_SEND=false
WHATSAPP_MCP_STRICT_READONLY=true
WHATSAPP_MCP_ALLOWLIST_ENABLED=true
WHATSAPP_MCP_ALLOWLIST_FILE=/data/allowed_contacts.json
WHATSAPP_MCP_TRUST_PROXY=true
EOF
chmod 600 .env

docker compose up -d --build
```

Verify locally on the VM:
```bash
curl -s http://127.0.0.1:3456/health
# -> {"ok":true}

# Should return 401 Unauthorized without token:
curl -i http://127.0.0.1:3456/mcp
```

---

## 4. Expose Securely Over HTTPS

### Option A: Cloudflare Tunnel (Recommended — Zero Open Inbound Ports)
1. In Cloudflare Zero Trust, create a named tunnel pointing a hostname (e.g. `wa-mcp.yourdomain.com`) to `http://127.0.0.1:3456`.
2. Install `cloudflared` on the VM and run it as a service.
3. Keep all inbound ports blocked in GCP VPC Firewall.

### Option B: Caddy Reverse Proxy (Direct HTTPS with Let's Encrypt)
1. Reserve a static external IP for the VM and point `wa-mcp.yourdomain.com` (A record) to it.
2. Allow only TCP `80` and `443` in GCP VPC Firewall (Caddy uses 80 for ACME HTTP-01 renewal and auto-redirects to HTTPS 443).
3. Install Caddy on the VM and copy `Caddyfile.example` to `/etc/caddy/Caddyfile` (with your domain), then `sudo systemctl reload caddy`.

---

## 5. Connect Clients

### Grok (`grok.com` / Grok App)
1. Go to **https://grok.com/connectors → + Add Connector → Custom**
2. **Server URL:** `https://wa-mcp.yourdomain.com/mcp`
3. **Header:** `Authorization: Bearer <your-token>`

### Antigravity (`~/.gemini/config/mcp_config.json`)
Replace your local `stdio` entry with the remote Streamable HTTP endpoint so Antigravity and Grok share the same single GCP WhatsApp session:

```json
{
  "mcpServers": {
    "whatsapp": {
      "url": "https://wa-mcp.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

### Managing Your Allowlist on GCP
Edit `~/app/whatsapp-mcp/data/allowed_contacts.json` on the VM at any time — changes hot-reload immediately with zero container restart.
