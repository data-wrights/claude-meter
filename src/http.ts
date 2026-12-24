// Minimal JSON-over-HTTPS client shared by all API modules.
// No "vscode" import: keep this module testable with plain Node.
import * as https from "https";
import { ExtensionError } from "./types";

const MAX_BODY_BYTES = 1_000_000;
export const DEFAULT_RETRY_AFTER_MS = 60_000;

let userAgent = "claude-meter";

/** Set once at activation, e.g. "claude-meter/1.3.0". */
export function setUserAgent(ua: string): void {
  userAgent = ua;
}

/**
 * Parse a Retry-After header, which may be delta-seconds ("120") or an HTTP-date.
 * Falls back to 60 s when the header is missing or unparseable.
 */
export function parseRetryAfter(
  header: string | string[] | undefined,
  now: number = Date.now()
): Date {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  if (raw) {
    if (/^\d+$/.test(raw)) {
      return new Date(now + Number(raw) * 1000);
    }
    // HTTP-dates always contain a weekday/month name; this also stops Date.parse
    // from reading inputs like "-5" or "1.5" as years.
    const at = /[a-z]/i.test(raw) ? Date.parse(raw) : NaN;
    if (!isNaN(at)) {
      return new Date(Math.max(at, now));
    }
  }
  return new Date(now + DEFAULT_RETRY_AFTER_MS);
}

export interface GetJsonOptions {
  host: string;
  path: string;
  headers: Record<string, string>;
  /** Human-readable service name used in error messages, e.g. "Anthropic API". */
  label: string;
  /** Message for 401/403 responses. */
  authErrorMessage?: string;
  timeoutMs?: number;
}

/** GET a JSON object. Never rejects: failures resolve to an ExtensionError. */
export function getJson<T extends object>(opts: GetJsonOptions): Promise<T | ExtensionError> {
  const timeoutMs = opts.timeoutMs ?? 10_000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | ExtensionError): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const req = https.request(
      {
        hostname: opts.host,
        path: opts.path,
        method: "GET",
        headers: { "User-Agent": userAgent, Accept: "application/json", ...opts.headers },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let body = "";
        let bytes = 0;
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_BODY_BYTES) {
            finish({ kind: "parse-error", message: `${opts.label} response was too large.` });
            req.destroy();
            return;
          }
          body += chunk;
        });
        res.on("end", () => {
          if (status === 401 || status === 403) {
            finish({
              kind: "token-expired",
              message: opts.authErrorMessage ?? `${opts.label} rejected the credentials (HTTP ${status}).`,
              httpStatus: status,
            });
            return;
          }
          if (status === 429) {
            finish({
              kind: "rate-limited",
              message: `Rate limited by ${opts.label}.`,
              retryAfter: parseRetryAfter(res.headers["retry-after"]),
              httpStatus: status,
            });
            return;
          }
          if (status < 200 || status >= 300) {
            finish({ kind: "api-error", message: `${opts.label} returned HTTP ${status}.`, httpStatus: status });
            return;
          }
          try {
            const parsed: unknown = JSON.parse(body);
            if (typeof parsed !== "object" || parsed === null) {
              finish({ kind: "parse-error", message: `${opts.label} returned an unexpected response.` });
              return;
            }
            finish(parsed as T);
          } catch {
            finish({ kind: "parse-error", message: `Failed to parse ${opts.label} response as JSON.` });
          }
        });
      }
    );

    req.on("timeout", () => {
      finish({ kind: "network-error", message: `${opts.label} request timed out after ${timeoutMs / 1000}s.` });
      req.destroy();
    });
    req.on("error", (err: Error) => {
      finish({ kind: "network-error", message: `Network error: ${err.message}` });
    });
    req.end();
  });
}
