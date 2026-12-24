// Auto-detection of Claude Code credentials (files + macOS Keychain).
// No "vscode" import: keep this module testable with plain Node.
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { TokenResult, TokenType } from "./types";

/** Keychain service name Claude Code uses on macOS. */
const KEYCHAIN_SERVICE = "Claude Code-credentials";
const CREDENTIALS_FILE = ".credentials.json";

export function detectTokenType(token: string): TokenType {
  if (token.startsWith("sk-ant-admin")) { return "admin-key"; }  // e.g. sk-ant-admin01-...
  if (token.startsWith("sk-ant-oat"))    { return "oauth"; }  // Claude Code OAuth access token
  if (token.startsWith("sk-ant-"))       { return "api-key"; }
  return "oauth";
}

interface CredentialsFileShape {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    scopes?: string[];
    subscriptionType?: string;
    rateLimitTier?: string;
  };
  organizationUuid?: string;
}

/** Parse the JSON stored by Claude Code (file or Keychain). Returns null if no usable token. */
export function parseCredentials(raw: string): TokenResult | null {
  let data: CredentialsFileShape;
  try {
    data = JSON.parse(raw) as CredentialsFileShape;
  } catch {
    return null;
  }
  const oauth = data?.claudeAiOauth;
  const accessToken = oauth?.accessToken;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    return null;
  }
  return {
    token: accessToken,
    source: "auto-claude-code",
    tokenType: detectTokenType(accessToken),
    expiresAt: normalizeExpiry(oauth?.expiresAt),
    orgUuid: typeof data.organizationUuid === "string" ? data.organizationUuid : undefined,
  };
}

/** Accept expiry in Unix ms (what Claude Code writes) or Unix seconds, defensively. */
function normalizeExpiry(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) { return undefined; }
  return value < 1e12 ? value * 1000 : value;
}

export function isTokenExpired(token: TokenResult, now: number = Date.now()): boolean {
  return token.expiresAt !== undefined && token.expiresAt <= now;
}

/** Candidate credential file locations, most specific first. */
export function getCredentialsFilePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string[] {
  const candidates: string[] = [];

  // Claude Code honors CLAUDE_CONFIG_DIR as an override for ~/.claude
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    candidates.push(path.join(configDir, CREDENTIALS_FILE));
  }

  // Claude Code standard path
  candidates.push(path.join(home, ".claude", CREDENTIALS_FILE));

  if (platform === "win32" && env.APPDATA) {
    candidates.push(
      path.join(env.APPDATA, "Claude", CREDENTIALS_FILE),
      path.join(env.APPDATA, "claude", CREDENTIALS_FILE)
    );
  } else if (platform === "darwin") {
    candidates.push(path.join(home, "Library", "Application Support", "Claude", CREDENTIALS_FILE));
  } else if (platform === "linux") {
    candidates.push(path.join(home, ".config", "claude", CREDENTIALS_FILE));
  }

  return [...new Set(candidates)];
}

async function readCredentialsFile(filePath: string): Promise<TokenResult | null> {
  try {
    return parseCredentials(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

/** macOS: Claude Code stores credentials in the login Keychain instead of a file. */
function readMacKeychain(): Promise<TokenResult | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
      { timeout: 5_000 },
      (err, stdout) => {
        resolve(err ? null : parseCredentials(String(stdout).trim()));
      }
    );
  });
}

/** Find Claude Code's OAuth token: credential files first, then (macOS only) the Keychain. */
export async function readAutoDetectedToken(): Promise<TokenResult | null> {
  for (const credPath of getCredentialsFilePaths()) {
    const result = await readCredentialsFile(credPath);
    if (result) { return result; }
  }
  if (process.platform === "darwin") {
    return readMacKeychain();
  }
  return null;
}
