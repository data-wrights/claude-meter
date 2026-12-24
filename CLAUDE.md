# Claude Meter — Developer Guide

## What is this?

A VS Code extension that displays Claude subscription usage (daily/weekly percentages, token counts, or enterprise spend) in the status bar. Published as **DataWrights.claude-meter** on the VS Code Marketplace.

## Quick Reference

- **Language**: TypeScript (strict mode, ES2022 target, CommonJS modules)
- **Build**: `npm run compile` (runs `tsc -p ./`)
- **Watch**: `npm run watch`
- **Package**: `npx @vscode/vsce package`
- **Output**: compiled JS goes to `./out/`
- **Lint**: `npm run lint` (ESLint flat config in `eslint.config.mjs`, type-aware)
- **Test**: `npm test` (compiles, then runs `node --test out/test/*.test.js`)
- **CI**: `.github/workflows/ci.yml` — compile, lint, test, package `.vsix` (uploaded as an artifact) on push/PR
- **Release**: `.github/workflows/release.yml` — on `v*` tag push: GitHub release + Marketplace publish (Entra ID via OIDC)
- **No runtime dependencies** — only VS Code API and Node built-ins

## Architecture

```
extension.ts          Entry point. Orchestrates the refresh cycle and registers commands.
                      Holds lastState (AnySnapshot), lastError and notification dedupe.
                      render() redraws status bar + detail panel from that state.

tokenProvider.ts      (vscode) Resolves the token: SecretStorage manual token first, then
                      auto-detection. Enter/clear token, and migration of the legacy
                      plaintext claudeMeter.manualToken setting into SecretStorage.

credentials.ts        (pure) Claude Code credential discovery: CLAUDE_CONFIG_DIR,
                      ~/.claude/.credentials.json + platform paths, macOS Keychain
                      ("Claude Code-credentials" via /usr/bin/security). detectTokenType,
                      parseCredentials, isTokenExpired.

http.ts               (pure) Shared getJson<T>() over https: status -> ExtensionError
                      mapping, Retry-After parsing, timeout, body-size cap, User-Agent.

usageApi.ts           OAuth usage — GET /api/oauth/usage on api.anthropic.com.
                      Returns five_hour/seven_day utilization windows (0-100 scale).
                      normalizeResponse() divides by 100 to get 0-1 fractions.

adminApi.ts           Admin key usage — GET /v1/organizations/usage_report/messages
                      (7 daily buckets incl. today). aggregateBuckets() is pure.

enterpriseApi.ts      Enterprise spend — discovers account UUID via fallback endpoints on
                      claude.ai (cached per token), then gets dollar-based spend/limit.

usageMath.ts          (pure) Severity scale (80% high / 100% exhausted), formatting,
                      trend + burn-rate math, history reducers.

historyStore.ts       globalState wrapper for history/daily tuples; clears history when
                      the account type (oauth/admin) changes.

config.ts             Thin wrapper over vscode.workspace.getConfiguration("claudeMeter").
                      Returns typed ExtensionConfig. Reports which keys changed.

statusBar.ts          Renders the status bar item and markdown tooltips. Live countdown
                      when a window is exhausted; calls back to refresh when it ends.

detailPanel.ts        Webview panel: bars, pacing, sparklines, 30-day history. Colors come
                      from --vscode-charts-* theme variables.

refreshScheduler.ts   (pure) Polling interval, one-shot retries (clamped), debounced and
                      coalesced triggers (never two refreshes at once).

errorHandler.ts       Notifications for errors, threshold alerts and window resets.

types.ts              Interfaces — API responses, snapshots, AnySnapshot, config, history
                      tuples, error types, isExtensionError().

test/*.test.ts        node:test unit tests for the pure modules.
```

Modules marked (pure) must not import `vscode` so tests can run under plain Node.

## Data Flow

1. `activate()` → create status bar → migrate legacy token setting → start scheduler → `scheduler.trigger()`
2. `performRefresh()` → `resolveToken()` → skip known-expired auto tokens → branch by token type:
   - OAuth → `fetchUsage()` → if no five_hour/seven_day → try enterprise path
   - Admin → `fetchAdminUsage()`
   - Enterprise → `fetchAccountUuid()` + `fetchEnterpriseSpend()`
3. Record history → `succeed()` sets `lastState` and calls `render()` (status bar + detail panel)
4. Check thresholds → notify if high usage

All refreshes go through `RefreshScheduler.trigger()`, which coalesces overlapping requests.
Display-only setting changes call `render()` without hitting the API.

## Key Design Decisions

- **History uses compact tuples** (`[timestamp, slot1, slot2]`) instead of objects to minimize globalState JSON size. slot1/slot2 meaning depends on account type (see types.ts comments).
- **Utilization values**: API returns 0-100, internally normalized to 0-1 fractions after `normalizeResponse()`. Status bar displays as 0-100%.
- **Error deduplication**: `lastNotifiedErrorKind` in extension.ts prevents showing the same error notification repeatedly. It is reset only by a successful fetch, a manual refresh, a token change, or a credential file change.
- **Token-expired auto-retry**: For auto-detected Claude Code tokens, schedules a 30s retry (Claude Code may refresh the token in the background). Tokens whose `expiresAt` has passed are not sent at all.
- **Rate limits**: 429s back off using Retry-After (seconds or HTTP-date, min 10s); regular interval ticks are skipped while a retry is pending.
- **File watcher on credentials**: Monitors the credential files (debounced 1s) so token refreshes trigger an immediate re-fetch. The macOS Keychain can't be watched; it relies on the interval and retries.
- **Token storage**: Manual tokens live in `context.secrets` under `claudeMeter.manualToken`. The old setting of the same name is deprecated and migrated automatically.

## Storage

Uses `extensionContext.globalState` (via `HistoryStore`):
- `claudeMeter.history` — rolling array of up to 60 `HistoryTuple` entries (~10h at 10-min intervals)
- `claudeMeter.daily` — up to 90 `DailyAggregate` entries (3 months of daily peaks)
- `claudeMeter.historyKind` — `"oauth"` or `"admin"`; history is cleared when it changes

Uses `extensionContext.secrets`:
- `claudeMeter.manualToken` — manually entered OAuth token or admin key

## Settings (package.json `contributes.configuration`)

All under the `claudeMeter.*` namespace:
- `refreshIntervalMinutes` (10) — poll frequency, 1-60 min
- `manualToken` ("") — **deprecated**; migrated to SecretStorage on activation and cleared
- `accountUuid` ("") — manual enterprise account UUID
- `statusBarPosition` ("right") — left or right side
- `statusBarPriority` (100) — position within side
- `showModelBreakdown` (false) — Opus/Sonnet sub-bars in tooltip
- `displayMode` ("used") — show used% or remaining%
- `notifyAtThreshold` (0.9) — warning notification threshold
- `notifyOnReset` (true) — notify when an exhausted window resets

## Commands

- `claudeMeter.refresh` — force immediate refresh
- `claudeMeter.showDetails` — open detail webview panel
- `claudeMeter.configure` — prompt for a manual token (stored in SecretStorage)
- `claudeMeter.clearToken` — delete the stored manual token

## Common Patterns

- **Adding a new setting**: Add to `package.json` contributes.configuration, add field to `ExtensionConfig` in types.ts, read it in config.ts `getConfig()`, use it where needed. If changing it must re-fetch data (not just re-render), add it to the refetch check in `onConfigChange` in extension.ts.
- **Adding a new command**: Register in `package.json` contributes.commands, implement in `activate()` in extension.ts via `vscode.commands.registerCommand`.
- **Changing status bar display**: Edit `showUsage()` / `buildTooltip()` in statusBar.ts.
- **Changing detail panel**: Edit `buildHtml()` in detailPanel.ts (raw HTML string builder).
- **New API integration**: Create a new `*Api.ts` file that calls `getJson()` from http.ts and checks results with `isExtensionError()`, then add a new branch in `performRefresh()`.
- **Adding tests**: Put pure logic in a module without a `vscode` import and add `src/test/<name>.test.ts` using `node:test` + `node:assert/strict`. Pass `now` explicitly to time-dependent functions.

## Conventions

- No external runtime dependencies — keep it that way
- Strict TypeScript — no `any` types
- Error handling returns `ExtensionError` union types rather than throwing
- Status bar icons use VS Code codicons: `$(pulse)`, `$(warning)`, `$(alert)`, `$(error)`, `$(clock)`, `$(key)`, `$(loading~spin)`
- Tooltip content uses `vscode.MarkdownString` with theme icons enabled but **not** `isTrusted` (no command links are needed; error text may contain server-provided strings)
- Severity thresholds come from `severityOf()` in usageMath.ts — don't hardcode percentages

## Release Checklist

When asked to do a release, follow these steps in order:

1. **Update README.md** — ensure all new features, settings, commands, and status bar examples are documented
2. **Bump version** in `package.json` (`npm version X.Y.Z --no-git-tag-version` also updates the lockfile)
3. **Commit all changes** and push to `origin/main`; wait for CI to pass
4. *(Optional)* **Draft release notes**: `gh release create vX.Y.Z --draft --title "vX.Y.Z — ..." --notes-file notes.md`
5. **Tag and push**: `git tag vX.Y.Z && git push origin vX.Y.Z`

The tag triggers `.github/workflows/release.yml`, which builds, lints, tests, checks that the tag
matches `package.json`, packages the `.vsix`, attaches it to the GitHub release (creating one with
generated notes if none exists), and then publishes to the Marketplace.
If a draft release was used, publish it afterwards (`gh release edit vX.Y.Z --draft=false`).

Marketplace publishing uses Microsoft Entra ID via GitHub OIDC — no PAT to expire. The
`claude-meter-publisher` app registration (repo variables `AZURE_CLIENT_ID` / `AZURE_TENANT_ID`)
has a federated credential for the `marketplace` GitHub environment, which only `v*` tags can use,
and is a Contributor on the DataWrights publisher. To publish by hand: `az login`, then
`npx @vscode/vsce publish --azure-credential --packagePath claude-meter-X.Y.Z.vsix`.

Every CI run on `main`/PRs also uploads a test `.vsix` as a workflow artifact (kept 30 days).

## Roadmap

See [roadmap.md](roadmap.md) for planned features and release milestones.
