import * as vscode from "vscode";
import { ExtensionConfig } from "./types";

export const SECTION = "claudeMeter";

export function getConfig(): ExtensionConfig {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return {
    refreshIntervalMinutes: cfg.get<number>("refreshIntervalMinutes", 10),
    accountUuid: cfg.get<string>("accountUuid", ""),
    statusBarPosition: cfg.get<"left" | "right">("statusBarPosition", "right"),
    statusBarPriority: cfg.get<number>("statusBarPriority", 100),
    showModelBreakdown: cfg.get<boolean>("showModelBreakdown", false),
    notifyAtThreshold: cfg.get<number>("notifyAtThreshold", 0.9),
    displayMode: cfg.get<"used" | "remaining">("displayMode", "used"),
    notifyOnReset: cfg.get<boolean>("notifyOnReset", true),
  };
}

/** Calls back with a predicate telling which `claudeMeter.*` keys changed. */
export function onConfigChange(
  callback: (affects: (key: string) => boolean) => void,
  disposables: vscode.Disposable[]
): void {
  vscode.workspace.onDidChangeConfiguration(
    (e) => {
      if (e.affectsConfiguration(SECTION)) {
        callback((key) => e.affectsConfiguration(`${SECTION}.${key}`));
      }
    },
    undefined,
    disposables
  );
}
