import { getJson } from "./http";
import { AdminSnapshot, AdminUsageBucket, ExtensionError, isExtensionError } from "./types";

const HOST = "api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
/** Days covered by the "week" total, including today. */
const WEEK_DAYS = 7;

interface RawResult {
  uncached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: {
    ephemeral_1h_input_tokens?: number;
    ephemeral_5m_input_tokens?: number;
  };
  output_tokens?: number;
  [key: string]: unknown;
}

interface RawBucket {
  starting_at: string;
  ending_at: string;
  results: RawResult[];
}

export interface RawUsageReport {
  data: RawBucket[];
  has_more?: boolean;
}

function sumBucket(bucket: RawBucket): AdminUsageBucket {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const r of bucket.results ?? []) {
    inputTokens += (r.uncached_input_tokens ?? 0)
                 + (r.cache_read_input_tokens ?? 0)
                 + (r.cache_creation?.ephemeral_1h_input_tokens ?? 0)
                 + (r.cache_creation?.ephemeral_5m_input_tokens ?? 0);
    outputTokens += r.output_tokens ?? 0;
  }
  return {
    startingAt: bucket.starting_at,
    endingAt: bucket.ending_at,
    inputTokens,
    outputTokens,
  };
}

/** UTC midnight (WEEK_DAYS - 1) days before `now`, so the range holds exactly WEEK_DAYS daily buckets. */
export function weekStartUtc(now: Date = new Date()): string {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - (WEEK_DAYS - 1));
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

/** Sum daily buckets into today + week totals. */
export function aggregateBuckets(report: RawUsageReport, now: Date = new Date()): AdminSnapshot {
  const todayPrefix = now.toISOString().slice(0, 10); // UTC "YYYY-MM-DD"

  let today: AdminUsageBucket | null = null;
  const week: AdminUsageBucket = { startingAt: "", endingAt: "", inputTokens: 0, outputTokens: 0 };

  for (const b of report.data ?? []) {
    const summed = sumBucket(b);
    week.inputTokens += summed.inputTokens;
    week.outputTokens += summed.outputTokens;
    if (!week.startingAt) { week.startingAt = summed.startingAt; }
    week.endingAt = summed.endingAt;
    if (summed.startingAt.startsWith(todayPrefix)) {
      today = summed;
    }
  }

  return { today, week, fetchedAt: now };
}

export async function fetchAdminUsage(adminKey: string): Promise<AdminSnapshot | ExtensionError> {
  const now = new Date();
  // With bucket_width=1d the API returns 7 buckets per page by default. Request
  // exactly WEEK_DAYS buckets starting WEEK_DAYS-1 days ago so today's bucket is
  // always on the first page.
  const qs = `starting_at=${encodeURIComponent(weekStartUtc(now))}&bucket_width=1d&limit=${WEEK_DAYS}`;
  const report = await getJson<RawUsageReport>({
    host: HOST,
    path: `/v1/organizations/usage_report/messages?${qs}`,
    headers: {
      "x-api-key": adminKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    label: "Admin API",
    authErrorMessage: "Admin API key rejected (401/403). Ensure you are using an sk-ant-admin-... key.",
    timeoutMs: 15_000,
  });
  if (isExtensionError(report)) { return report; }
  return aggregateBuckets(report, now);
}
