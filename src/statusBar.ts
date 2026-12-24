import * as vscode from "vscode";
import {
  UsageSnapshot, AdminSnapshot, EnterpriseSnapshot, ExtensionError, ExtensionConfig, HistoryTuple, UsageWindow,
} from "./types";
import {
  buildProgressBar, calcBurnRate, formatClockTime, formatExhaustion, formatTimeRemaining, formatTokens,
  parseResetAt, severityOf, Severity, trendInfo,
} from "./usageMath";

const ICONS: Record<Severity, string> = {
  normal: "$(pulse)",
  high: "$(alert)",
  exhausted: "$(warning)",
};

function foregroundFor(severity: Severity): vscode.ThemeColor | undefined {
  if (severity === "exhausted") { return new vscode.ThemeColor("statusBarItem.errorForeground"); }
  if (severity === "high") { return new vscode.ThemeColor("statusBarItem.warningForeground"); }
  return undefined;
}

function backgroundFor(severity: Severity): vscode.ThemeColor | undefined {
  return severity === "exhausted" ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
}

function updatedFooter(fetchedAt: Date): string {
  return `---\n_Updated at ${formatClockTime(fetchedAt)} · Click for details_`;
}

/** Tooltip markdown with codicon support. No command links are used, so it is not trusted. */
function newTooltip(): vscode.MarkdownString {
  return new vscode.MarkdownString("", true);
}

export class ClaudeUsageStatusBar {
  private item: vscode.StatusBarItem;
  private cooldownTimer: ReturnType<typeof setInterval> | null = null;
  private cooldownResetAt: string | null = null;

  /** `onCooldownEnd` fires when an exhausted window's countdown reaches zero. */
  constructor(config: ExtensionConfig, private readonly onCooldownEnd: () => void) {
    const alignment =
      config.statusBarPosition === "left"
        ? vscode.StatusBarAlignment.Left
        : vscode.StatusBarAlignment.Right;

    this.item = vscode.window.createStatusBarItem("claudeMeter.usage", alignment, config.statusBarPriority);
    this.item.command = "claudeMeter.showDetails";
    this.item.name = "Claude Meter";
    this.item.show();
  }

  showUsage(snapshot: UsageSnapshot, config: ExtensionConfig, history: HistoryTuple[] = []): void {
    const fiveH = snapshot.fiveHour;
    const sevenD = snapshot.sevenDay;

    const fivePct = fiveH ? Math.round(fiveH.utilization * 100) : null;
    const sevenPct = sevenD ? Math.round(sevenD.utilization * 100) : null;
    const remaining = config.displayMode === "remaining";
    const displayPct = (pct: number) => remaining ? Math.max(0, 100 - pct) : pct;

    const severity = severityOf(Math.max(fivePct ?? 0, sevenPct ?? 0));
    const isOverLimit = severity === "exhausted";

    // Cooldown: when at 100%, show a live countdown instead of the normal text
    if (isOverLimit) {
      // Pick the earliest reset time among exhausted windows
      const candidates: number[] = [];
      if ((fivePct ?? 0) >= 100 && fiveH) { candidates.push(new Date(fiveH.resets_at).getTime()); }
      if ((sevenPct ?? 0) >= 100 && sevenD) { candidates.push(new Date(sevenD.resets_at).getTime()); }
      const earliest = candidates.filter((t) => !isNaN(t)).sort((a, b) => a - b)[0];
      if (earliest !== undefined) {
        this.startCooldown(new Date(earliest).toISOString());
      }
    } else {
      this.stopCooldown();
    }

    if (isOverLimit && this.cooldownResetAt) {
      // The cooldown timer keeps the text updated between refreshes
      this.updateCooldownText(false);
    } else {
      // Trend arrows — only ↑/↓ shown in the status bar (→ omitted to keep it compact)
      const arrow = (slot: 1 | 2, pct: number) => {
        const a = trendInfo(history, slot, pct).arrow;
        return a === "→" ? "" : a;
      };
      const parts: string[] = [];
      if (fivePct !== null && fiveH) {
        parts.push(`Daily:${displayPct(fivePct)}%${arrow(1, fivePct)}·${formatTimeRemaining(fiveH.resets_at)}`);
      }
      if (sevenPct !== null && sevenD) {
        parts.push(`Weekly:${displayPct(sevenPct)}%${arrow(2, sevenPct)}·${formatTimeRemaining(sevenD.resets_at)}`);
      }
      this.item.text = `${ICONS[severity]} ${parts.join("  ")}`;
    }

    this.item.color = foregroundFor(severity);
    this.item.backgroundColor = backgroundFor(severity);
    this.item.tooltip = this.buildTooltip(snapshot, config, history);
  }

  showAdminUsage(snapshot: AdminSnapshot): void {
    this.stopCooldown();
    const todayTok = snapshot.today
      ? formatTokens(snapshot.today.inputTokens + snapshot.today.outputTokens)
      : "—";
    const weekTok = formatTokens(snapshot.week.inputTokens + snapshot.week.outputTokens);

    this.item.text = `$(pulse) Today:${todayTok}  Week:${weekTok}`;
    this.item.color = undefined;
    this.item.backgroundColor = undefined;

    const md = newTooltip();
    md.appendMarkdown("**Claude Meter (Admin API)**\n\n");
    const fmtBucket = (label: string, b: { inputTokens: number; outputTokens: number } | null) => {
      if (!b) { return; }
      md.appendMarkdown(
        `**${label}**: ${formatTokens(b.inputTokens + b.outputTokens)} tokens  \n` +
        `In: ${formatTokens(b.inputTokens)} · Out: ${formatTokens(b.outputTokens)}\n\n`
      );
    };
    fmtBucket("Today (UTC)", snapshot.today);
    fmtBucket("Past 7 Days", snapshot.week);
    md.appendMarkdown(updatedFooter(snapshot.fetchedAt));
    this.item.tooltip = md;
  }

  showEnterpriseUsage(snapshot: EnterpriseSnapshot, config: ExtensionConfig): void {
    this.stopCooldown();
    const pct = snapshot.monthlyLimit > 0
      ? Math.round((snapshot.usageCredits / snapshot.monthlyLimit) * 100)
      : 0;
    const remaining = config.displayMode === "remaining";
    const shownPct = remaining ? Math.max(0, 100 - pct) : pct;
    const label = remaining ? "remaining" : "used";
    const severity = severityOf(pct);
    const spent = snapshot.usageCredits.toFixed(2);
    const limit = snapshot.monthlyLimit.toFixed(0);

    this.item.text = `${ICONS[severity]} $${spent}/$${limit} (${shownPct}%)`;
    this.item.color = foregroundFor(severity);
    this.item.backgroundColor = backgroundFor(severity);

    const md = newTooltip();
    md.appendMarkdown("**Claude Meter (Enterprise)**\n\n");
    md.appendMarkdown(`**Spend**: $${spent} of $${limit} (${shownPct}% ${label})\n\n`);
    md.appendMarkdown(updatedFooter(snapshot.fetchedAt));
    this.item.tooltip = md;
  }

  showEnterpriseUnavailable(): void {
    this.stopCooldown();
    this.item.text = "$(pulse) Claude: Enterprise";
    this.item.color = undefined;
    this.item.backgroundColor = undefined;
    this.item.tooltip =
      "Enterprise account detected — click for details on how to enable spend tracking.";
  }

  showLoading(): void {
    this.item.text = "$(loading~spin) Claude";
    this.item.tooltip = "Fetching Claude usage data...";
    this.item.color = undefined;
    this.item.backgroundColor = undefined;
  }

  showError(error: ExtensionError): void {
    this.stopCooldown();
    const messages: Record<ExtensionError["kind"], string> = {
      "no-token": "$(key) Claude: No token",
      "token-expired": "$(warning) Claude: Auth expired",
      "api-error": "$(error) Claude: API error",
      "rate-limited": "$(clock) Claude: Rate limited",
      "network-error": "$(warning) Claude: Offline",
      "parse-error": "$(error) Claude: Parse error",
    };
    this.item.text = messages[error.kind] ?? "$(error) Claude: Error";
    this.item.color = new vscode.ThemeColor("statusBarItem.errorForeground");
    this.item.backgroundColor = undefined;

    if (error.kind === "token-expired") {
      const md = newTooltip();
      md.appendText(`${error.message}\n\n`);
      md.appendMarkdown("_Will auto-refresh once Claude Code renews your credentials._");
      this.item.tooltip = md;
    } else {
      this.item.tooltip = error.message;
    }
  }

  private buildTooltip(
    snapshot: UsageSnapshot,
    config: ExtensionConfig,
    history: HistoryTuple[]
  ): vscode.MarkdownString {
    const md = newTooltip();
    md.appendMarkdown("**Claude Meter**\n\n");

    const isRemaining = config.displayMode === "remaining";
    const modeLabel = isRemaining ? "remaining" : "used";

    const line = (w: UsageWindow, label: string, extra: string) => {
      const pct = Math.round(w.utilization * 100);
      const shownPct = isRemaining ? Math.max(0, 100 - pct) : pct;
      md.appendMarkdown(
        `**${label}**: \`${buildProgressBar(w.utilization)}\` ${shownPct}% ${modeLabel}${extra}  \n` +
        `Resets in **${formatTimeRemaining(w.resets_at)}** (${parseResetAt(w.resets_at)})\n\n`
      );
    };

    const withTrend = (w: UsageWindow | null, label: string, slotIndex: 1 | 2) => {
      if (!w) { return; }
      const pct = Math.round(w.utilization * 100);
      const { arrow, delta } = trendInfo(history, slotIndex, pct);
      const displayDelta = delta !== null ? (isRemaining ? -delta : delta) : null;
      const trendStr = displayDelta !== null
        ? ` ${arrow} ${displayDelta >= 0 ? "+" : ""}${displayDelta}% vs 1h ago`
        : "";

      // Burn rate / pacing line
      let burnStr = "";
      const burn = calcBurnRate(history, slotIndex, pct, w.resets_at);
      if (burn && pct < 100) {
        const rateStr = `~${burn.ratePctPerHour.toFixed(1)}%/hr`;
        if (burn.hoursToExhaustion !== null) {
          const exhaust = formatExhaustion(burn.hoursToExhaustion, "short");
          burnStr = `  \n$(watch) ${rateStr} · Exhausted in ~${exhaust}${burn.onPaceToExceed ? " (before reset)" : ""}`;
        } else {
          burnStr = `  \n$(watch) ${rateStr}`;
        }
      }
      line(w, label, `${trendStr}${burnStr}`);
    };

    withTrend(snapshot.fiveHour, "Daily", 1);
    withTrend(snapshot.sevenDay, "Weekly", 2);

    if (config.showModelBreakdown) {
      // Model breakdown windows don't have dedicated history slots — show without trend
      if (snapshot.sevenDayOpus) { line(snapshot.sevenDayOpus, "Weekly (Opus)", ""); }
      if (snapshot.sevenDaySonnet) { line(snapshot.sevenDaySonnet, "Weekly (Sonnet)", ""); }
    }

    md.appendMarkdown(updatedFooter(snapshot.fetchedAt));
    return md;
  }

  private startCooldown(resetsAt: string): void {
    // Avoid restarting if already counting down to the same target
    if (this.cooldownResetAt === resetsAt && this.cooldownTimer !== null) { return; }
    this.stopCooldown();
    this.cooldownResetAt = resetsAt;
    this.cooldownTimer = setInterval(() => { this.updateCooldownText(true); }, 60_000);
  }

  /**
   * Only the timer tick fires `onCooldownEnd`. If fresh data already says "now"
   * (the API can lag the reset), waiting for the next regular refresh avoids a
   * tight refresh loop.
   */
  private updateCooldownText(fromTimer: boolean): void {
    if (!this.cooldownResetAt) { return; }
    const remaining = formatTimeRemaining(this.cooldownResetAt);
    if (remaining === "now") {
      this.item.text = "$(clock) Claude: Resetting...";
      this.stopCooldown();
      if (fromTimer) { this.onCooldownEnd(); }
    } else {
      this.item.text = `$(clock) Claude: Resets in ${remaining}`;
    }
  }

  private stopCooldown(): void {
    if (this.cooldownTimer !== null) {
      clearInterval(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    this.cooldownResetAt = null;
  }

  dispose(): void {
    this.stopCooldown();
    this.item.dispose();
  }
}
