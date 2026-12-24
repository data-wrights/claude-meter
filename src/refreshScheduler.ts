// Polling interval, one-shot retries, debouncing, and refresh coalescing.
// No "vscode" import: keep this module testable with plain Node.

export const MIN_RETRY_DELAY_MS = 1_000;
export const DEFAULT_RETRY_DELAY_MS = 60_000;

/** Guard against NaN/negative/tiny delays, which would make setTimeout fire immediately. */
export function clampRetryDelay(delayMs: number): number {
  if (!Number.isFinite(delayMs)) { return DEFAULT_RETRY_DELAY_MS; }
  return Math.max(MIN_RETRY_DELAY_MS, delayMs);
}

type Timer = ReturnType<typeof setTimeout>;

export class RefreshScheduler {
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: Timer | null = null;
  private debounceTimer: Timer | null = null;
  private inFlight: Promise<void> | null = null;
  private queued = false;

  constructor(
    private readonly callback: () => Promise<void>,
    private readonly onError: (err: unknown) => void = () => undefined
  ) {}

  /** (Re)start the polling interval. Pending retries are kept. */
  start(intervalMinutes: number): void {
    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer);
    }
    const intervalMs = Math.max(1, intervalMinutes) * 60 * 1000;
    this.intervalTimer = setInterval(() => {
      // A pending retry (rate-limit backoff, token-refresh wait) supersedes the regular tick.
      if (this.retryTimer === null) {
        void this.trigger();
      }
    }, intervalMs);
  }

  /**
   * Run the refresh now. If one is already running, a single follow-up run is
   * queued and the returned promise resolves after it.
   */
  trigger(): Promise<void> {
    if (this.inFlight) {
      this.queued = true;
      return this.inFlight;
    }
    this.inFlight = (async () => {
      try {
        do {
          this.queued = false;
          try {
            await this.callback();
          } catch (err) {
            this.onError(err);
          }
        } while (this.queued);
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  /** Trigger after `delayMs` of quiet; repeated calls restart the wait. */
  triggerDebounced(delayMs: number): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.trigger();
    }, delayMs);
  }

  /** Schedule a one-shot retry after `delayMs`. Cancels any pending retry. */
  scheduleRetry(delayMs: number): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.trigger();
    }, clampRetryDelay(delayMs));
  }

  stop(): void {
    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  dispose(): void {
    this.stop();
  }
}
