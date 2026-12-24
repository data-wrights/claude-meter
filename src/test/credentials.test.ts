import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "path";
import { detectTokenType, getCredentialsFilePaths, isTokenExpired, parseCredentials } from "../credentials";

test("detectTokenType", () => {
  assert.equal(detectTokenType("sk-ant-admin01-abc"), "admin-key");
  assert.equal(detectTokenType("sk-ant-admin-abc"), "admin-key");
  assert.equal(detectTokenType("sk-ant-oat01-abc"), "oauth");
  assert.equal(detectTokenType("sk-ant-api03-abc"), "api-key");
  assert.equal(detectTokenType("some-other-bearer"), "oauth");
});

test("parseCredentials reads Claude Code's JSON", () => {
  const raw = JSON.stringify({
    claudeAiOauth: { accessToken: "sk-ant-oat01-xyz", refreshToken: "r", expiresAt: 1_800_000_000_000 },
    organizationUuid: "org-123",
  });
  assert.deepEqual(parseCredentials(raw), {
    token: "sk-ant-oat01-xyz",
    source: "auto-claude-code",
    tokenType: "oauth",
    expiresAt: 1_800_000_000_000,
    orgUuid: "org-123",
  });
});

test("parseCredentials treats small expiresAt values as seconds", () => {
  const raw = JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: 1_800_000_000 } });
  assert.equal(parseCredentials(raw)?.expiresAt, 1_800_000_000_000);
});

test("parseCredentials rejects unusable input", () => {
  assert.equal(parseCredentials("not json"), null);
  assert.equal(parseCredentials("null"), null);
  assert.equal(parseCredentials("{}"), null);
  assert.equal(parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: "" } })), null);
});

test("isTokenExpired", () => {
  const base = { token: "t", source: "auto-claude-code" as const, tokenType: "oauth" as const };
  assert.equal(isTokenExpired({ ...base }, 1000), false);
  assert.equal(isTokenExpired({ ...base, expiresAt: 999 }, 1000), true);
  assert.equal(isTokenExpired({ ...base, expiresAt: 1001 }, 1000), false);
});

test("getCredentialsFilePaths honors CLAUDE_CONFIG_DIR first", () => {
  const home = path.join(path.sep, "home", "u");
  const custom = path.join(path.sep, "custom");
  const paths = getCredentialsFilePaths({ CLAUDE_CONFIG_DIR: custom }, "linux", home);
  assert.deepEqual(paths, [
    path.join(custom, ".credentials.json"),
    path.join(home, ".claude", ".credentials.json"),
    path.join(home, ".config", "claude", ".credentials.json"),
  ]);
});

test("getCredentialsFilePaths without CLAUDE_CONFIG_DIR", () => {
  const home = path.join(path.sep, "Users", "u");
  const paths = getCredentialsFilePaths({}, "darwin", home);
  assert.equal(paths[0], path.join(home, ".claude", ".credentials.json"));
  assert.equal(paths.length, 2);
});
