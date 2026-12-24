import { getJson } from "./http";
import { EnterpriseSnapshot, ExtensionError, isExtensionError } from "./types";

const CLAUDE_HOST = "claude.ai";
/** How long to remember that account-UUID discovery failed before trying again. */
const NEGATIVE_CACHE_MS = 60 * 60 * 1000;

interface OverageResponse {
  monthly_credit_limit?: number;
  usage_credits?: number;
  [key: string]: unknown;
}

interface AccountResponse {
  uuid?: string;
  id?: string;
  account_uuid?: string;
  [key: string]: unknown;
}

function fetchJson<T extends object>(token: string, path: string): Promise<T | ExtensionError> {
  return getJson<T>({
    host: CLAUDE_HOST,
    path,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    label: "claude.ai",
    authErrorMessage: "claude.ai rejected the request — Bearer token auth may not be supported on this endpoint.",
    timeoutMs: 10_000,
  });
}

// Discovery can hit three endpoints, so cache the outcome for the current token.
let accountUuidCache: { token: string; uuid: string | null; expiresAt: number } | null = null;

/**
 * Try to discover the account UUID from a few common claude.ai profile endpoints.
 * Returns null if none respond with a recognisable UUID field.
 */
export async function fetchAccountUuid(token: string, now: number = Date.now()): Promise<string | null> {
  if (accountUuidCache && accountUuidCache.token === token && accountUuidCache.expiresAt > now) {
    return accountUuidCache.uuid;
  }

  const candidates = ["/api/account", "/api/auth/current_user", "/api/bootstrap"];
  let found: string | null = null;
  for (const path of candidates) {
    const result = await fetchJson<AccountResponse>(token, path);
    if (isExtensionError(result)) { continue; }
    const uuid = result.uuid ?? result.id ?? result.account_uuid;
    if (typeof uuid === "string" && uuid.length > 0) {
      found = uuid;
      break;
    }
  }

  accountUuidCache = {
    token,
    uuid: found,
    expiresAt: found ? Number.POSITIVE_INFINITY : now + NEGATIVE_CACHE_MS,
  };
  return found;
}

export async function fetchEnterpriseSpend(
  token: string,
  orgUuid: string,
  accountUuid: string
): Promise<EnterpriseSnapshot | ExtensionError> {
  const path =
    `/api/organizations/${encodeURIComponent(orgUuid)}/overage_spend_limit` +
    `?account_uuid=${encodeURIComponent(accountUuid)}`;

  const result = await fetchJson<OverageResponse>(token, path);
  if (isExtensionError(result)) { return result; }

  const { usage_credits, monthly_credit_limit } = result;
  if (typeof usage_credits !== "number" || typeof monthly_credit_limit !== "number") {
    return {
      kind: "parse-error",
      message: "Enterprise usage response is missing expected fields (usage_credits / monthly_credit_limit).",
    };
  }

  return {
    usageCredits: usage_credits,
    monthlyLimit: monthly_credit_limit,
    fetchedAt: new Date(),
  };
}
