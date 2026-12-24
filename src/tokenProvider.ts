import * as vscode from "vscode";
import { detectTokenType, readAutoDetectedToken } from "./credentials";
import { TokenResult, ExtensionError } from "./types";

/** SecretStorage key for a manually entered token. */
export const MANUAL_TOKEN_SECRET_KEY = "claudeMeter.manualToken";
/** Legacy plaintext setting that older versions used for the manual token. */
const LEGACY_SETTING = "manualToken";

export async function resolveToken(
  secrets: vscode.SecretStorage
): Promise<TokenResult | ExtensionError> {
  // 1. Manual override takes highest priority
  const manual = (await secrets.get(MANUAL_TOKEN_SECRET_KEY))?.trim();
  if (manual) {
    return { token: manual, source: "manual-setting", tokenType: detectTokenType(manual) };
  }

  // 2. Auto-detect from Claude Code credentials (file or macOS Keychain)
  const auto = await readAutoDetectedToken();
  if (auto) {
    return auto;
  }

  // 3. No token found
  return {
    kind: "no-token",
    message:
      "Could not find a Claude OAuth token. " +
      "Run \"Claude Meter: Enter Token\", " +
      "or make sure Claude Code is installed and signed in.",
  };
}

/** Prompt for a token and store it in SecretStorage. Returns true if one was saved. */
export async function promptForManualToken(secrets: vscode.SecretStorage): Promise<boolean> {
  const value = await vscode.window.showInputBox({
    title: "Claude Meter: Enter Token",
    prompt:
      "Paste a Claude OAuth bearer token or an sk-ant-admin-... key. " +
      "It is stored in VS Code's secure storage, not in settings.",
    password: true,
    placeHolder: "Token",
    ignoreFocusOut: true,
  });
  const token = value?.trim();
  if (!token) {
    return false;
  }
  await secrets.store(MANUAL_TOKEN_SECRET_KEY, token);
  return true;
}

export async function clearManualToken(secrets: vscode.SecretStorage): Promise<void> {
  await secrets.delete(MANUAL_TOKEN_SECRET_KEY);
}

/**
 * Move a token from the legacy plaintext `claudeMeter.manualToken` setting into
 * SecretStorage and clear the setting. Returns true if a token was migrated.
 */
export async function migrateManualTokenSetting(secrets: vscode.SecretStorage): Promise<boolean> {
  const cfg = vscode.workspace.getConfiguration("claudeMeter");
  const info = cfg.inspect<string>(LEGACY_SETTING);
  if (!info) {
    return false;
  }

  const nonEmpty = (v: string | undefined): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  // Workspace value wins over global, matching how VS Code resolves the setting.
  const value = nonEmpty(info.workspaceValue) ?? nonEmpty(info.globalValue);
  if (!value) {
    return false;
  }

  await secrets.store(MANUAL_TOKEN_SECRET_KEY, value);

  const targets: [unknown, vscode.ConfigurationTarget][] = [
    [info.globalValue, vscode.ConfigurationTarget.Global],
    [info.workspaceValue, vscode.ConfigurationTarget.Workspace],
  ];
  for (const [current, target] of targets) {
    if (current !== undefined) {
      try {
        await cfg.update(LEGACY_SETTING, undefined, target);
      } catch {
        // e.g. no workspace open; nothing more we can do
      }
    }
  }
  return true;
}
