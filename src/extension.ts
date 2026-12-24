import * as vscode from "vscode";
import * as path from "path";
import { ClaudeUsageStatusBar } from "./statusBar";
import { fetchUsage, normalizeResponse } from "./usageApi";
import { fetchAdminUsage } from "./adminApi";
import { fetchAccountUuid, fetchEnterpriseSpend } from "./enterpriseApi";
import {
  resolveToken, promptForManualToken, clearManualToken, migrateManualTokenSetting, MANUAL_TOKEN_SECRET_KEY,
} from "./tokenProvider";
import { getCredentialsFilePaths, isTokenExpired } from "./credentials";
import { RefreshScheduler } from "./refreshScheduler";
import { DetailPanel } from "./detailPanel";
import { ErrorHandler } from "./errorHandler";
import { HistoryStore } from "./historyStore";
import { setUserAgent } from "./http";
import { getConfig, onConfigChange } from "./config";
import {
  AnySnapshot, ExtensionConfig, ExtensionError, TokenSource, UsageWindow, isExtensionError,
} from "./types";

/** Wait this long after Claude Code rewrites its credentials (it may write several times). */
const CREDENTIALS_DEBOUNCE_MS = 1_000;
/** Retry interval while waiting for Claude Code to refresh an expired token. */
const TOKEN_REFRESH_RETRY_MS = 30_000;
/** Minimum back-off after a 429. */
const MIN_RATE_LIMIT_BACKOFF_MS = 10_000;
/** Refresh shortly after an exhausted window's countdown reaches zero. */
const COOLDOWN_END_REFRESH_MS = 15_000;

let context: vscode.ExtensionContext;
let statusBar: ClaudeUsageStatusBar;
let scheduler: RefreshScheduler;
let errorHandler: ErrorHandler;
let historyStore: HistoryStore;

// Last successful result, and the current error (if the latest refresh failed)
let lastState: AnySnapshot = null;
let lastError: ExtensionError | null = null;
// Kind of the last error we notified about, so repeated failures don't spam popups
let lastNotifiedErrorKind: ExtensionError["kind"] | null = null;

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  context = ctx;
  setUserAgent(`claude-meter/${String((ctx.extension.packageJSON as { version?: string }).version ?? "dev")}`);
  errorHandler = new ErrorHandler();
  historyStore = new HistoryStore(ctx.globalState);

  const config = getConfig();
  statusBar = createStatusBar(config);
  statusBar.showLoading();

  scheduler = new RefreshScheduler(performRefresh, (err) => {
    console.error("Claude Meter: refresh failed", err);
  });

  ctx.subscriptions.push(
    { dispose: () => statusBar.dispose() },
    scheduler,
    { dispose: () => DetailPanel.disposeCurrent() },

    vscode.commands.registerCommand("claudeMeter.refresh", () => {
      lastNotifiedErrorKind = null;
      statusBar.showLoading();
      void scheduler.trigger();
    }),

    vscode.commands.registerCommand("claudeMeter.showDetails", () => {
      DetailPanel.show(lastState, historyStore.get(), getConfig());
    }),

    // Saving or clearing the secret fires secrets.onDidChange, which refreshes.
    vscode.commands.registerCommand("claudeMeter.configure", async () => {
      if (await promptForManualToken(ctx.secrets)) {
        lastNotifiedErrorKind = null;
      }
    }),

    vscode.commands.registerCommand("claudeMeter.clearToken", async () => {
      await clearManualToken(ctx.secrets);
      lastNotifiedErrorKind = null;
      // onDidChange may not fire if nothing was stored; a duplicate trigger is coalesced.
      void scheduler.trigger();
      void vscode.window.showInformationMessage("Claude Meter: Saved token cleared.");
    }),

    ctx.secrets.onDidChange((e) => {
      if (e.key === MANUAL_TOKEN_SECRET_KEY) {
        lastNotifiedErrorKind = null;
        void scheduler.trigger();
      }
    })
  );

  onConfigChange((affects) => {
    const cfg = getConfig();

    if (affects("manualToken")) {
      // Someone put a token in the legacy plaintext setting: move it to secure storage.
      void migrateLegacyToken();
    }
    if (affects("statusBarPosition") || affects("statusBarPriority")) {
      // Alignment and priority are fixed at creation, so recreate the item.
      statusBar.dispose();
      statusBar = createStatusBar(cfg);
      render(cfg);
    }
    if (affects("refreshIntervalMinutes")) {
      scheduler.start(cfg.refreshIntervalMinutes);
    }

    if (affects("refreshIntervalMinutes") || affects("accountUuid")) {
      lastNotifiedErrorKind = null;
      void scheduler.trigger();
    } else {
      // Display-only settings: re-render from the data we already have.
      render(cfg);
    }
  }, ctx.subscriptions);

  // Watch credential files so a Claude Code token refresh triggers an immediate re-fetch
  for (const credPath of getCredentialsFilePaths()) {
    const pattern = new vscode.RelativePattern(
      vscode.Uri.file(path.dirname(credPath)),
      path.basename(credPath)
    );
    const watcher = vscode.workspace.createFileSystemWatcher(pattern, false, false, true);
    const onCredChange = () => {
      lastNotifiedErrorKind = null; // allow errors to surface again after a credential update
      scheduler.triggerDebounced(CREDENTIALS_DEBOUNCE_MS);
    };
    ctx.subscriptions.push(watcher, watcher.onDidCreate(onCredChange), watcher.onDidChange(onCredChange));
  }

  await migrateLegacyToken();

  scheduler.start(config.refreshIntervalMinutes);
  void scheduler.trigger();
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}

function createStatusBar(config: ExtensionConfig): ClaudeUsageStatusBar {
  return new ClaudeUsageStatusBar(config, () => scheduler.scheduleRetry(COOLDOWN_END_REFRESH_MS));
}

async function migrateLegacyToken(): Promise<void> {
  try {
    if (await migrateManualTokenSetting(context.secrets)) {
      void vscode.window.showInformationMessage(
        "Claude Meter: Your manual token was moved from settings.json to VS Code's secure storage."
      );
    }
  } catch (err) {
    console.error("Claude Meter: token migration failed", err);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render(config: ExtensionConfig = getConfig()): void {
  const history = historyStore.get();
  if (lastError) {
    statusBar.showError(lastError);
  } else if (!lastState) {
    statusBar.showLoading();
  } else {
    switch (lastState.kind) {
      case "oauth":                  statusBar.showUsage(lastState.data, config, history.recent); break;
      case "admin":                  statusBar.showAdminUsage(lastState.data); break;
      case "enterprise":             statusBar.showEnterpriseUsage(lastState.data, config); break;
      case "enterprise-unavailable": statusBar.showEnterpriseUnavailable(); break;
    }
  }
  DetailPanel.updateIfOpen(lastState, history, config);
}

function succeed(state: AnySnapshot, config: ExtensionConfig): void {
  lastState = state;
  lastError = null;
  lastNotifiedErrorKind = null;
  render(config);
}

function fail(error: ExtensionError): void {
  lastError = error;
  statusBar.showError(error);
  if (lastNotifiedErrorKind !== error.kind) {
    lastNotifiedErrorKind = error.kind;
    // Not awaited: the promise only settles when the user dismisses the notification.
    void errorHandler.handleError(error);
  }
}

/** Report an API error and schedule a retry where one makes sense. */
function failWithRetry(error: ExtensionError, tokenSource: TokenSource): void {
  fail(error);
  if (error.kind === "token-expired" && tokenSource === "auto-claude-code") {
    // Claude Code may refresh the token in the background
    scheduler.scheduleRetry(TOKEN_REFRESH_RETRY_MS);
  } else if (error.kind === "rate-limited") {
    const delayMs = error.retryAfter ? error.retryAfter.getTime() - Date.now() : NaN;
    scheduler.scheduleRetry(Number.isFinite(delayMs) ? Math.max(delayMs, MIN_RATE_LIMIT_BACKOFF_MS) : NaN);
  }
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

async function performRefresh(): Promise<void> {
  const config = getConfig();

  const token = await resolveToken(context.secrets);
  if (isExtensionError(token)) {
    fail(token);
    return;
  }

  if (token.source === "auto-claude-code" && isTokenExpired(token)) {
    // Don't spend a request on a token we know is expired; wait for Claude Code to renew it.
    failWithRetry(
      { kind: "token-expired", message: "Your Claude Code token has expired." },
      token.source
    );
    return;
  }

  switch (token.tokenType) {
    case "admin-key":
      await performAdminRefresh(token.token, config);
      break;
    case "oauth":
      await performOauthRefresh(token.token, token.source, config, token.orgUuid);
      break;
    case "api-key":
      fail({
        kind: "api-error",
        message: "Regular API keys (sk-ant-...) cannot access usage data. Use an OAuth token (via Claude Code) or an admin key (sk-ant-admin-...).",
      });
      break;
  }
}

async function performOauthRefresh(
  token: string,
  tokenSource: TokenSource,
  config: ExtensionConfig,
  orgUuid: string | undefined
): Promise<void> {
  const apiResult = await fetchUsage(token);
  if (isExtensionError(apiResult)) {
    failWithRetry(apiResult, tokenSource);
    return;
  }

  // Enterprise accounts don't have five_hour / seven_day windows — try the enterprise path
  if (!apiResult.five_hour && !apiResult.seven_day) {
    await performEnterpriseRefresh(token, orgUuid, config);
    return;
  }

  const snapshot = normalizeResponse(apiResult);
  const pctOf = (w: UsageWindow | null) => (w ? Math.round(w.utilization * 100) : null);
  await historyStore.record("oauth", pctOf(snapshot.fiveHour), pctOf(snapshot.sevenDay), snapshot.fetchedAt);

  succeed({ kind: "oauth", data: snapshot }, config);

  const windows: [UsageWindow | null, string, string][] = [
    [snapshot.fiveHour, "five_hour", "Daily"],
    [snapshot.sevenDay, "seven_day", "Weekly"],
  ];
  for (const [w, key, label] of windows) {
    if (!w) { continue; }
    errorHandler.notifyIfHighUsage(w.utilization, key, label, config.notifyAtThreshold);
    errorHandler.trackExhaustion(w.utilization, key, label, config.notifyOnReset);
  }
}

async function performEnterpriseRefresh(
  token: string,
  orgUuid: string | undefined,
  config: ExtensionConfig
): Promise<void> {
  const unavailable = () => succeed({ kind: "enterprise-unavailable" }, config);

  if (!orgUuid) {
    unavailable();
    return;
  }

  // Resolve account UUID: manual config first, then auto-detect from profile endpoints
  const accountUuid = config.accountUuid.trim() || (await fetchAccountUuid(token));
  if (!accountUuid) {
    unavailable();
    return;
  }

  const result = await fetchEnterpriseSpend(token, orgUuid, accountUuid);
  if (isExtensionError(result)) {
    unavailable();
    return;
  }

  succeed({ kind: "enterprise", data: result }, config);
}

async function performAdminRefresh(adminKey: string, config: ExtensionConfig): Promise<void> {
  const result = await fetchAdminUsage(adminKey);
  if (isExtensionError(result)) {
    failWithRetry(result, "manual-setting");
    return;
  }

  const todayK = result.today
    ? Math.round((result.today.inputTokens + result.today.outputTokens) / 1000)
    : null;
  await historyStore.record("admin", todayK, null, result.fetchedAt);

  succeed({ kind: "admin", data: result }, config);
}
