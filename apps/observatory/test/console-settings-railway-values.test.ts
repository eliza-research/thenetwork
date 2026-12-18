import { describe, expect, test } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const env = (extra: Record<string, unknown>) => ({
  PLATFORM_ENV: "production",
  BUILD_ID: "a".repeat(40),
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example",
    NETWORK_DATABASE_URL: "postgres://u:p@db.example/main",
    OBSERVATORY_AUDIT_DATABASE_URL: "postgres://u:p@db.example/audit",
    ...extra,
  }),
});

describe("consoleSettings ignored Railway values", () => {
  test("a non-string RAILWAY_ value is skipped with the rest of the Railway settings", () => {
    const settings = consoleSettings(env({ RAILWAY_PORT: 4747, RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app" }));
    expect(settings).not.toHaveProperty("RAILWAY_PORT");
    expect(settings).not.toHaveProperty("RAILWAY_PUBLIC_DOMAIN");
    expect(settings.PLATFORM_ENV).toBe("production");
  });

  test("a non-string console setting is still refused", () => {
    expect(() => consoleSettings(env({ OBSERVATORY_CF_ACCESS_AUD: 42 }))).toThrow("Console settings must be strings");
  });
});
