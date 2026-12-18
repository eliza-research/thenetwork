import { describe, expect, test } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const env = (overrides: Record<string, string> = {}) => ({
  PLATFORM_ENV: "production",
  BUILD_ID: "a".repeat(40),
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example",
    NETWORK_DATABASE_URL: "postgres://user:pass@db.example/network",
    OBSERVATORY_AUDIT_DATABASE_URL: "postgres://user:pass@db.example/audit",
    ...overrides,
  }),
});

describe("consoleSettings required values", () => {
  test("whitespace-only Cloudflare Access team or audience is refused", () => {
    expect(() => consoleSettings(env({ OBSERVATORY_CF_ACCESS_TEAM: "   " }))).toThrow(/OBSERVATORY_CF_ACCESS_TEAM/);
    expect(() => consoleSettings(env({ OBSERVATORY_CF_ACCESS_AUD: " \t" }))).toThrow(/OBSERVATORY_CF_ACCESS_AUD/);
  });

  test("a whitespace-only allowed-origins value is refused", () => {
    expect(() => consoleSettings(env({ OBSERVATORY_ALLOWED_ORIGINS: "   " }))).toThrow(/OBSERVATORY_ALLOWED_ORIGINS/);
  });

  test("complete settings still pass", () => {
    expect(consoleSettings(env()).OBSERVATORY_ALLOWED_ORIGINS).toBe("https://console.example");
  });
});
