/**
 * DingTalk credentials (AppKey / AppSecret / robot code) persistence.
 *
 * The secret is the bot's identity: whoever holds it can send messages as the
 * robot, read its files and update its cards. It therefore lives in its own
 * 0600 file under the storage directory — never in `config.json` (which the
 * settings page round-trips wholesale) and never in a log line.
 *
 * Precedence: the private file first, environment variables as the fallback.
 * A settings-page save must take effect immediately — an operator who just
 * typed an AppSecret would otherwise watch the old env credential keep being
 * used. Containers that inject the secret as env simply never write the file.
 */

import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir, writePrivateFile } from "../utils/secure-fs.js";
import { DEFAULT_CARD_TEMPLATE_ID, type DingTalkCredentials } from "./types.js";

/** Shape persisted to `credentials.json`. */
export interface StoredCredentials {
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  cardTemplateId?: string;
  savedAt: string;
}

export interface ResolvedCredentials {
  credentials: DingTalkCredentials;
  source: "file" | "env";
}

function credentialsPath(storageDir: string): string {
  return path.join(storageDir, "credentials.json");
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Normalise a partial credential set into the full shape, or `undefined`. */
export function normalizeCredentials(input: {
  clientId?: unknown;
  clientSecret?: unknown;
  robotCode?: unknown;
  cardTemplateId?: unknown;
}): DingTalkCredentials | undefined {
  const clientId = nonEmpty(input.clientId);
  const clientSecret = nonEmpty(input.clientSecret);
  if (!clientId || !clientSecret) return undefined;
  return {
    clientId,
    clientSecret,
    robotCode: nonEmpty(input.robotCode) ?? clientId,
    cardTemplateId: nonEmpty(input.cardTemplateId) ?? DEFAULT_CARD_TEMPLATE_ID,
  };
}

function readStored(storageDir: string): StoredCredentials | undefined {
  const file = credentialsPath(storageDir);
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as StoredCredentials;
    if (typeof parsed?.clientId !== "string" || typeof parsed?.clientSecret !== "string") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Resolve the credentials from the environment only (no disk access). */
export function credentialsFromEnv(env: NodeJS.ProcessEnv = process.env): DingTalkCredentials | undefined {
  return normalizeCredentials({
    clientId: env.DINGTALK_CLIENT_ID,
    clientSecret: env.DINGTALK_CLIENT_SECRET,
    robotCode: env.DINGTALK_ROBOT_CODE,
    cardTemplateId: env.DINGTALK_CARD_TEMPLATE_ID,
  });
}

/** Load credentials: the private file first, environment as the fallback. */
export function loadCredentials(storageDir: string, env: NodeJS.ProcessEnv = process.env): ResolvedCredentials | undefined {
  const stored = readStored(storageDir);
  const fromFile = stored ? normalizeCredentials(stored) : undefined;
  if (fromFile) return { credentials: fromFile, source: "file" };
  const fromEnv = credentialsFromEnv(env);
  return fromEnv ? { credentials: fromEnv, source: "env" } : undefined;
}

/**
 * Persist credentials. An empty `clientSecret` keeps the stored one, so the
 * settings page can resubmit the form (client id / robot code edits) without
 * ever being shown the secret again.
 */
export function saveCredentials(
  storageDir: string,
  input: { clientId?: unknown; clientSecret?: unknown; robotCode?: unknown; cardTemplateId?: unknown },
): DingTalkCredentials | undefined {
  const stored = readStored(storageDir);
  const merged = normalizeCredentials({
    clientId: input.clientId ?? stored?.clientId,
    clientSecret: nonEmpty(input.clientSecret) ?? stored?.clientSecret,
    robotCode: input.robotCode ?? stored?.robotCode,
    cardTemplateId: input.cardTemplateId ?? stored?.cardTemplateId,
  });
  if (!merged) return undefined;
  ensurePrivateDir(storageDir);
  const payload: StoredCredentials = {
    clientId: merged.clientId,
    clientSecret: merged.clientSecret,
    robotCode: merged.robotCode,
    cardTemplateId: merged.cardTemplateId,
    savedAt: new Date().toISOString(),
  };
  writePrivateFile(credentialsPath(storageDir), JSON.stringify(payload, null, 2));
  return merged;
}

/** Forget the stored credentials (logout). */
export function clearCredentials(storageDir: string): void {
  const file = credentialsPath(storageDir);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    // best effort — a missing file is the desired end state anyway
  }
}

/** Non-secret projection for the settings page / status payloads. */
export function publicCredentialView(storageDir: string): {
  clientId?: string;
  robotCode?: string;
  cardTemplateId?: string;
  secretSet: boolean;
  source?: "file" | "env";
} {
  const resolved = loadCredentials(storageDir);
  if (!resolved) return { secretSet: false };
  const { credentials, source } = resolved;
  return {
    clientId: credentials.clientId,
    robotCode: credentials.robotCode,
    cardTemplateId: credentials.cardTemplateId,
    secretSet: true,
    source,
  };
}