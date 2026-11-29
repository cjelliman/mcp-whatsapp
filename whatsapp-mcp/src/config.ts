import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AppConfig {
  dataDir: string;
  authDir: string;
  downloadsDir: string;
  dbPath: string;
  allowlistFile: string;
  allowlistEnvEntries: string[];
  allowlistEnabledExplicit: boolean | null;
}

export function getConfig(): AppConfig {
  const dataDir =
    process.env.WHATSAPP_MCP_DATA_DIR?.trim() ||
    path.join(os.homedir(), ".local", "share", "whatsapp-mcp");
  const authDir = path.join(dataDir, "auth");
  const downloadsDir = path.join(dataDir, "downloads");
  const dbPath = path.join(dataDir, "whatsapp.db");
  const allowlistFile =
    process.env.WHATSAPP_MCP_ALLOWLIST_FILE?.trim() ||
    path.join(dataDir, "allowed_contacts.json");

  const rawEnvContacts = process.env.WHATSAPP_MCP_ALLOWED_CONTACTS?.trim() || "";
  const allowlistEnvEntries = rawEnvContacts
    ? rawEnvContacts
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const rawEnabled = process.env.WHATSAPP_MCP_ALLOWLIST_ENABLED?.trim().toLowerCase();
  const allowlistEnabledExplicit =
    rawEnabled === "true" || rawEnabled === "1"
      ? true
      : rawEnabled === "false" || rawEnabled === "0"
        ? false
        : null;

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });

  // Create a starter allowlist file when explicitly enabled and missing.
  if (allowlistEnabledExplicit === true && !fs.existsSync(allowlistFile)) {
    fs.mkdirSync(path.dirname(allowlistFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      allowlistFile,
      `${JSON.stringify({ contacts: [] }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 }
    );
  }

  return {
    dataDir,
    authDir,
    downloadsDir,
    dbPath,
    allowlistFile,
    allowlistEnvEntries,
    allowlistEnabledExplicit,
  };
}

export function logStderr(level: "INFO" | "WARN" | "ERROR", message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [whatsapp-mcp] [${level}] ${message}\n`);
}
