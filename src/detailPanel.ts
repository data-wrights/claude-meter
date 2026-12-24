import * as vscode from "vscode";
import {
  UsageSnapshot, AdminSnapshot, EnterpriseSnapshot, HistoryTuple, DailyAggregate, ExtensionConfig,
  AnySnapshot, HistoryData, UsageWindow,
} from "./types";
import { calcBurnRate, formatClockTime, formatExhaustion, formatTokens, parseResetAt, severityOf, Severity } from "./usageMath";

// Theme-aware colors: VS Code exposes chart colors to webviews as CSS variables.
const SHARED_CSS = `
  :root {
    --cm-normal: var(--vscode-charts-green, #4ec9b0);
    --cm-high: var(--vscode-charts-orange, #ff8c00);
    --cm-exhausted: var(--vscode-charts-red, #f44747);
    --cm-accent: var(--vscode-charts-orange, #E87B39);
  }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); padding: 24px; color: var(--vscode-foreground); background: var(--vscode-editor-background); max-width: 600px; }
  h2 { margin-top: 0; font-size: 1.2em; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 8px; }
  .fetched { font-size: 0.8em; color: var(--vscode-descriptionForeground); margin-bottom: 20px; }
  .window-row { margin-bottom: 24px; }
  .window-label { font-weight: 600; margin-bottom: 6px; }
  .bar-track { background: var(--vscode-input-background); border: 1px solid var(--vscode-contrastBorder, transparent); border-radius: 4px; height: 18px; width: 100%; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 4px; transition: width 0.3s ease; min-width: 2px; background: var(--cm-normal); }
  .window-meta { display: flex; justify-content: space-between; margin-top: 4px; font-size: 0.85em; }
  .pct { font-weight: 600; color: var(--cm-normal); }
  .high { --cm-normal: var(--cm-high); }
  .exhausted { --cm-normal: var(--cm-exhausted); }
  .reset { color: var(--vscode-descriptionForeground); }
  .stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 24px; }
  .stat-card { background: var(--vscode-input-background); border: 1px solid var(--vscode-contrastBorder, transparent); border-radius: 6px; padding: 12px; }
  .stat-label { font-size: 0.75em; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
  .stat-value { font-size: 1.4em; font-weight: 600; color: var(--cm-accent); }
  .stat-sub { font-size: 0.75em; color: var(--vscode-descriptionForeground); margin-top: 2px; }
  .tip { margin-top: 16px; font-size: 0.8em; color: var(--vscode-descriptionForeground); border-top: 1px solid var(--vscode-panel-border); padding-top: 12px; }
  .history-section { margin-top: 24px; border-top: 1px solid var(--vscode-panel-border); padding-top: 16px; }
  .history-section h3 { margin-top: 0; margin-bottom: 12px; font-size: 0.95em; }
  .chart-label { font-size: 0.8em; color: var(--vscode-descriptionForeground); margin-bottom: 4px; margin-top: 14px; }
  .sparkline, .daily-chart { display: flex; align-items: flex-end; gap: 2px; margin-bottom: 4px; }
  .sparkline { height: 48px; }
  .daily-chart { height: 64px; padding-bottom: 18px; box-sizing: content-box; }
  .spark-bar, .day-bar { flex: 1; background: var(--cm-normal); border-radius: 2px 2px 0 0; min-height: 2px; position: relative; }
  .day-label { position: absolute; bottom: -16px; left: 0; right: 0; font-size: 8px; text-align: center; color: var(--vscode-descriptionForeground); overflow: hidden; }
  .burn-section { margin-top: 16px; margin-bottom: 24px; }
  .burn-section h3 { margin-top: 0; margin-bottom: 12px; font-size: 0.95em; }
  .burn-card { background: var(--vscode-input-background); border: 1px solid var(--vscode-contrastBorder, transparent); border-radius: 6px; padding: 12px; margin-bottom: 8px; }
  .burn-rate { font-size: 1.1em; font-weight: 600; color: var(--cm-normal); }
  .burn-exhaust { font-size: 0.85em; color: var(--vscode-descriptionForeground); margin-top: 4px; }
`;

const SPARKLINE_WINDOW_MS = 2 * 60 * 60 * 1000;

function htmlShell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <style>${SHARED_CSS}</style>
</head>
<body>
  <h2>${title}</h2>
  ${body}
</body>
</html>`;
}

/** CSS class for a severity ("" for normal). */
function sevClass(severity: Severity): string {
  return severity === "normal" ? "" : severity;
}

function buildSparkline(recent: HistoryTuple[], slotIndex: 1 | 2, label: string, now: number): string {
  const entries = recent.filter((e) => e[0] >= now - SPARKLINE_WINDOW_MS);
  if (entries.length < 2) { return ""; }
  const bars = entries.map((e) => {
    const val = e[slotIndex];
    if (val === null) { return `<div class="spark-bar" style="height:2px;" title="No data"></div>`; }
    const h = Math.max(2, Math.min(val, 100));
    const time = formatClockTime(new Date(e[0]));
    return `<div class="spark-bar ${sevClass(severityOf(val))}" style="height:${h}%;" title="${val}% @ ${time}"></div>`;
  }).join("");
  return `<div class="chart-label">${label}</div><div class="sparkline">${bars}</div>`;
}

function buildDailyChart(daily: DailyAggregate[], slotIndex: 1 | 2, label: string): string {
  const entries = daily.slice(-30);
  if (entries.length < 2) { return ""; }
  const bars = entries.map((e) => {
    const val = e[slotIndex];
    const day = e[0].slice(8); // "DD"
    if (val === null) {
      return `<div class="day-bar" style="height:2px;" title="${e[0]}: No data"><span class="day-label">${day}</span></div>`;
    }
    const h = Math.max(2, Math.min(val, 100));
    return `<div class="day-bar ${sevClass(severityOf(val))}" style="height:${h}%;" title="${e[0]}: peak ${val}%"><span class="day-label">${day}</span></div>`;
  }).join("");
  return `<div class="chart-label">${label}</div><div class="daily-chart">${bars}</div>`;
}

function buildAdminDailyChart(daily: DailyAggregate[]): string {
  const entries = daily.slice(-30);
  if (entries.length < 2) { return ""; }
  const maxVal = Math.max(...entries.map((e) => e[1] ?? 0), 1);
  const bars = entries.map((e) => {
    const val = e[1];
    const day = e[0].slice(8);
    if (val === null) {
      return `<div class="day-bar" style="height:2px;" title="${e[0]}: No data"><span class="day-label">${day}</span></div>`;
    }
    const h = Math.max(2, Math.round((val / maxVal) * 100));
    return `<div class="day-bar" style="height:${h}%;" title="${e[0]}: ${formatTokens(val * 1000)} tokens"><span class="day-label">${day}</span></div>`;
  }).join("");
  return `<div class="chart-label">Daily tokens (last 30 days, scaled to peak)</div><div class="daily-chart">${bars}</div>`;
}

function buildBurnRateSection(snapshot: UsageSnapshot, recent: HistoryTuple[]): string {
  const items: { label: string; slotIndex: 1 | 2; window: UsageWindow }[] = [];
  if (snapshot.fiveHour) { items.push({ label: "Daily", slotIndex: 1, window: snapshot.fiveHour }); }
  if (snapshot.sevenDay) { items.push({ label: "Weekly", slotIndex: 2, window: snapshot.sevenDay }); }

  const cards = items.map(({ label, slotIndex, window: w }) => {
    const pct = Math.round(w.utilization * 100);
    const burn = calcBurnRate(recent, slotIndex, pct, w.resets_at);
    if (!burn || pct >= 100) { return ""; }

    let exhaustStr = "";
    if (burn.hoursToExhaustion !== null) {
      const t = formatExhaustion(burn.hoursToExhaustion, "long");
      exhaustStr = `Projected exhaustion in <strong>${t}</strong>${burn.onPaceToExceed ? " (before reset)" : ""}`;
    }
    return `
      <div class="burn-card">
        <div class="burn-rate ${burn.onPaceToExceed ? "high" : ""}">${label}: ~${burn.ratePctPerHour.toFixed(1)}%/hr</div>
        ${exhaustStr ? `<div class="burn-exhaust">${exhaustStr}</div>` : ""}
      </div>`;
  }).filter(Boolean).join("");

  if (!cards) { return ""; }
  return `<section class="burn-section"><h3>Pacing</h3>${cards}</section>`;
}

function buildOauthHtml(snapshot: UsageSnapshot, history: HistoryData, config: ExtensionConfig): string {
  const isRemaining = config.displayMode === "remaining";
  const modeLabel = isRemaining ? "remaining" : "used";

  const windows: { label: string; data: UsageWindow | null }[] = [
    { label: "Daily",           data: snapshot.fiveHour },
    { label: "Weekly",          data: snapshot.sevenDay },
    { label: "Weekly (Opus)",   data: snapshot.sevenDayOpus },
    { label: "Weekly (Sonnet)", data: snapshot.sevenDaySonnet },
  ];

  const rows = windows.map(({ label, data: d }) => {
    if (!d) { return ""; }
    const rawPct = Math.round(d.utilization * 100);
    const shownPct = isRemaining ? Math.max(0, 100 - rawPct) : rawPct;
    return `
    <div class="window-row ${sevClass(severityOf(rawPct))}">
      <div class="window-label">${label}</div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(rawPct, 100)}%"></div></div>
      <div class="window-meta">
        <span class="pct">${shownPct}% ${modeLabel}</span>
        <span class="reset">Resets: ${parseResetAt(d.resets_at)}</span>
      </div>
    </div>`;
  }).join("");

  const now = Date.now();
  const { recent, daily } = history;
  const hasSparkline = recent.some((e) => e[0] >= now - SPARKLINE_WINDOW_MS);
  const historySection = (hasSparkline || daily.length >= 2) ? `
    <section class="history-section">
      <h3>Usage History</h3>
      ${buildSparkline(recent, 1, "Daily — last 2 hours", now)}
      ${buildSparkline(recent, 2, "Weekly — last 2 hours", now)}
      ${buildDailyChart(daily, 1, "Peak daily usage — last 30 days")}
    </section>` : "";

  return htmlShell("Claude Meter (Subscription)", `
    <div class="fetched">Last updated: ${snapshot.fetchedAt.toLocaleString()}</div>
    ${rows}
    ${buildBurnRateSection(snapshot, recent)}
    ${historySection}
    <div class="tip">Run <em>Claude Meter: Refresh Now</em> from the command palette to update.</div>
  `);
}

function buildAdminHtml(snapshot: AdminSnapshot, history: HistoryData): string {
  const { today, week } = snapshot;

  const statCard = (label: string, input: number, output: number) => `
    <div class="stat-card">
      <div class="stat-label">${label}</div>
      <div class="stat-value">${formatTokens(input + output)}</div>
      <div class="stat-sub">In: ${formatTokens(input)} · Out: ${formatTokens(output)}</div>
    </div>`;

  const cards = `
    <div class="stat-grid">
      ${today ? statCard("Today (UTC)", today.inputTokens, today.outputTokens) : ""}
      ${statCard("Past 7 Days", week.inputTokens, week.outputTokens)}
    </div>`;

  const chart = buildAdminDailyChart(history.daily);
  const chartSection = chart ? `
    <section class="history-section">
      <h3>Usage History</h3>
      ${chart}
    </section>` : "";

  return htmlShell("Claude Meter (Admin API)", `
    <div class="fetched">Last updated: ${snapshot.fetchedAt.toLocaleString()}</div>
    ${cards}
    ${chartSection}
    <div class="tip">
      Token counts include input (uncached, cache writes and cache reads) and output tokens.<br>
      For cost breakdowns, visit the <strong>Claude Console</strong> usage dashboard.
    </div>
  `);
}

function buildEnterpriseHtml(snapshot: EnterpriseSnapshot, config: ExtensionConfig): string {
  const isRemaining = config.displayMode === "remaining";
  const pct = snapshot.monthlyLimit > 0
    ? Math.round((snapshot.usageCredits / snapshot.monthlyLimit) * 100)
    : 0;
  const spent = snapshot.usageCredits.toFixed(2);
  const limit = snapshot.monthlyLimit.toFixed(2);
  const spendLabel = isRemaining
    ? `$${Math.max(0, snapshot.monthlyLimit - snapshot.usageCredits).toFixed(2)} remaining`
    : `$${spent} used`;

  const bar = `
    <div class="window-row ${sevClass(severityOf(pct))}">
      <div class="window-label">Monthly Spend</div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(pct, 100)}%"></div></div>
      <div class="window-meta">
        <span class="pct">${spendLabel}</span>
        <span class="reset">Limit: $${limit}</span>
      </div>
    </div>`;

  return htmlShell("Claude Meter (Enterprise)", `
    <div class="fetched">Last updated: ${snapshot.fetchedAt.toLocaleString()}</div>
    ${bar}
    <div class="tip">
      Monthly spend shown in dollars. Limit resets at the start of your billing period.<br>
      For a full cost breakdown by model, visit the <strong>Claude Console</strong>.
    </div>
  `);
}

function buildEnterpriseUnavailableHtml(): string {
  return htmlShell("Claude Meter (Enterprise)", `
    <p>Your account uses enterprise billing based on API spend — the individual rate-limit windows don't apply.</p>
    <p>The extension attempted to fetch your spend data from <code>claude.ai</code> using your OAuth token,
    but the endpoint requires browser session auth (cookie) rather than a Bearer token, so it could not be read automatically.</p>
    <h3>What you can do</h3>
    <ul>
      <li><strong>Set your account UUID manually</strong> — open VS Code settings and set
        <code>claudeMeter.accountUuid</code> to the value of the <code>account_uuid</code>
        query parameter you see in your browser when visiting the usage page on claude.ai.</li>
      <li><strong>Ask your org admin</strong> for an <code>sk-ant-admin-...</code> key and enter it with
        <em>Claude Meter: Enter Token</em>. This shows today's and 7-day token counts.</li>
    </ul>
    <div class="tip">Run <em>Claude Meter: Refresh Now</em> from the command palette to retry.</div>
  `);
}

function buildHtml(snapshot: AnySnapshot, history: HistoryData, config: ExtensionConfig): string {
  if (!snapshot) {
    return htmlShell("Claude Meter Details",
      `<p>No usage data available. Use <strong>Claude Meter: Refresh Now</strong> from the command palette.</p>`
    );
  }
  switch (snapshot.kind) {
    case "admin":                  return buildAdminHtml(snapshot.data, history);
    case "enterprise":             return buildEnterpriseHtml(snapshot.data, config);
    case "enterprise-unavailable": return buildEnterpriseUnavailableHtml();
    case "oauth":                  return buildOauthHtml(snapshot.data, history, config);
  }
}

export class DetailPanel {
  private static currentPanel: DetailPanel | undefined;
  private readonly panel: vscode.WebviewPanel;

  static updateIfOpen(snapshot: AnySnapshot, history: HistoryData, config: ExtensionConfig): void {
    DetailPanel.currentPanel?.update(snapshot, history, config);
  }

  static show(snapshot: AnySnapshot, history: HistoryData, config: ExtensionConfig): void {
    if (DetailPanel.currentPanel) {
      DetailPanel.currentPanel.update(snapshot, history, config);
      DetailPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "claudeMeterDetail",
      "Claude Meter Details",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: false, retainContextWhenHidden: false, localResourceRoots: [] }
    );
    DetailPanel.currentPanel = new DetailPanel(panel);
    DetailPanel.currentPanel.update(snapshot, history, config);
  }

  static disposeCurrent(): void {
    DetailPanel.currentPanel?.panel.dispose();
  }

  private constructor(panel: vscode.WebviewPanel) {
    this.panel = panel;
    panel.onDidDispose(() => { DetailPanel.currentPanel = undefined; });
  }

  private update(snapshot: AnySnapshot, history: HistoryData, config: ExtensionConfig): void {
    this.panel.webview.html = buildHtml(snapshot, history, config);
  }
}
