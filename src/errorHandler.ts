import * as vscode from "vscode";
import { ExtensionError } from "./types";

export class ErrorHandler {
  private thresholdNotifiedWindows = new Set<string>();
  private exhaustedWindows = new Set<string>();

  /**
   * Show a notification for errors that need user action. Callers should not
   * await this: the promise only settles when the user dismisses the message.
   */
  async handleError(error: ExtensionError): Promise<void> {
    switch (error.kind) {
      case "no-token": {
        const choice = await vscode.window.showWarningMessage(
          "Claude Meter: No authentication token found.",
          "Enter Token"
        );
        if (choice === "Enter Token") {
          await vscode.commands.executeCommand("claudeMeter.configure");
        }
        break;
      }

      case "token-expired":
        // Status bar already shows "Auth expired" — no popup to avoid repeated notifications
        // while waiting for Claude Code to auto-refresh the token.
        break;

      case "rate-limited": {
        const retryStr = error.retryAfter
          ? ` Retrying after ${error.retryAfter.toLocaleTimeString()}.`
          : "";
        await vscode.window.showInformationMessage(`Claude Meter: ${error.message}${retryStr}`);
        break;
      }

      // network-error, api-error, parse-error: surface in status bar tooltip only
      default:
        break;
    }
  }

  /** Notify once when a window crosses the threshold; reset when it drops below. A threshold of 1.0 or more disables this. */
  notifyIfHighUsage(
    utilization: number,
    windowKey: string,
    windowLabel: string,
    threshold: number
  ): void {
    if (threshold >= 1) {
      this.thresholdNotifiedWindows.clear();
      return;
    }
    if (utilization >= threshold) {
      if (!this.thresholdNotifiedWindows.has(windowKey)) {
        this.thresholdNotifiedWindows.add(windowKey);
        void vscode.window.showWarningMessage(
          `Claude Meter: ${windowLabel} utilization is at ` +
            `${Math.round(utilization * 100)}% ` +
            `(threshold: ${Math.round(threshold * 100)}%).`
        );
      }
    } else {
      this.thresholdNotifiedWindows.delete(windowKey);
    }
  }

  /** Track exhausted windows and notify when they reset. */
  trackExhaustion(
    utilization: number,
    windowKey: string,
    windowLabel: string,
    notifyOnReset: boolean
  ): void {
    if (utilization >= 1.0) {
      this.exhaustedWindows.add(windowKey);
    } else if (this.exhaustedWindows.has(windowKey)) {
      this.exhaustedWindows.delete(windowKey);
      if (notifyOnReset) {
        const pct = Math.round(utilization * 100);
        void vscode.window.showInformationMessage(
          `Claude Meter: Your ${windowLabel} limit just reset — you're back to ${pct}%.`
        );
      }
    }
  }
}
