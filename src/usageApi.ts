import { getJson } from "./http";
import { UsageApiResponse, UsageSnapshot, UsageWindow, ExtensionError } from "./types";

const USAGE_ENDPOINT_HOST = "api.anthropic.com";
const USAGE_ENDPOINT_PATH = "/api/oauth/usage";
const BETA_HEADER = "oauth-2025-04-20";

export function fetchUsage(token: string): Promise<UsageApiResponse | ExtensionError> {
  return getJson<UsageApiResponse>({
    host: USAGE_ENDPOINT_HOST,
    path: USAGE_ENDPOINT_PATH,
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": BETA_HEADER,
      "Content-Type": "application/json",
    },
    label: "Anthropic API",
    authErrorMessage: "Authentication failed. Token may be expired or invalid.",
    timeoutMs: 10_000,
  });
}

function normalizeWindow(w: UsageWindow | null | undefined): UsageWindow | null {
  if (!w || typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) {
    return null;
  }
  // API returns utilization as a percentage (e.g. 15.0 = 15%), normalize to 0–1
  return { utilization: w.utilization / 100, resets_at: w.resets_at };
}

export function normalizeResponse(raw: UsageApiResponse, fetchedAt: Date = new Date()): UsageSnapshot {
  return {
    fiveHour: normalizeWindow(raw.five_hour),
    sevenDay: normalizeWindow(raw.seven_day),
    sevenDayOpus: normalizeWindow(raw.seven_day_opus),
    sevenDaySonnet: normalizeWindow(raw.seven_day_sonnet),
    fetchedAt,
  };
}
