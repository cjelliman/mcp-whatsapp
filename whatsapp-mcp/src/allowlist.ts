import fs from "node:fs";
import type { AppConfig } from "./config.js";
import { logStderr } from "./config.js";
import type { WhatsAppStore } from "./store.js";

export interface AllowlistState {
  enabled: boolean;
  filePath: string;
  fileExists: boolean;
  entries: string[];
  allowedJids: Set<string> | null;
  parseError: string | null;
}

function readEntriesFromFile(filePath: string): { entries: string[]; error: string | null } {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (Array.isArray(parsed)) {
      return {
        entries: parsed.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean),
        error: null,
      };
    }

    if (
      parsed &&
      typeof parsed === "object" &&
      "contacts" in parsed &&
      Array.isArray((parsed as { contacts?: unknown }).contacts)
    ) {
      return {
        entries: ((parsed as { contacts: unknown[] }).contacts)
          .filter((v): v is string => typeof v === "string")
          .map((s) => s.trim())
          .filter(Boolean),
        error: null,
      };
    }

    return {
      entries: [],
      error: `Invalid format in ${filePath}: expected {"contacts": [...]} or a JSON array of strings.`,
    };
  } catch (err) {
    return {
      entries: [],
      error: `Failed to parse allowlist file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function loadAllowlistState(config: AppConfig, store: WhatsAppStore): AllowlistState {
  const fileExists = fs.existsSync(config.allowlistFile);

  let enabled: boolean;
  if (config.allowlistEnabledExplicit !== null) {
    enabled = config.allowlistEnabledExplicit;
  } else {
    enabled = fileExists || config.allowlistEnvEntries.length > 0;
  }

  if (!enabled) {
    return {
      enabled: false,
      filePath: config.allowlistFile,
      fileExists,
      entries: [],
      allowedJids: null,
      parseError: null,
    };
  }

  const combined = new Set<string>(config.allowlistEnvEntries);
  let parseError: string | null = null;

  if (fileExists) {
    const fileRes = readEntriesFromFile(config.allowlistFile);
    parseError = fileRes.error;
    if (parseError) {
      logStderr("ERROR", parseError);
    }
    for (const entry of fileRes.entries) {
      combined.add(entry);
    }
  }

  const entries = Array.from(combined);
  // Fail-closed: if allowlist is enabled and there is a parse error or 0 entries, allow 0 JIDs.
  const allowedJids = parseError ? new Set<string>() : store.resolveAllowedJids(entries);

  return {
    enabled: true,
    filePath: config.allowlistFile,
    fileExists,
    entries,
    allowedJids,
    parseError,
  };
}

export function assertJidAllowed(jid: string, allowlist: AllowlistState): void {
  if (!allowlist.enabled || allowlist.allowedJids === null) return;
  if (allowlist.parseError) {
    throw new Error(
      `Access denied: allowlist file has a syntax error (${allowlist.parseError}). Fix ${allowlist.filePath} to allow access.`
    );
  }
  if (!allowlist.allowedJids.has(jid)) {
    throw new Error(
      `Access denied: "${jid}" is not in your allowed contacts list. Add the contact name, phone number, or JID to ${allowlist.filePath} (or WHATSAPP_MCP_ALLOWED_CONTACTS).`
    );
  }
}
