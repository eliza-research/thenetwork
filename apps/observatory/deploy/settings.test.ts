import { describe, expect, it } from "vitest";
import { consoleSettings } from "./settings.ts";

const SHA = "434d0a30fee38bb3c1e115b59b68ccd27871f210";

const validRuntimeConfig = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    PLATFORM_ENV: "staging",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example.com",
    NETWORK_DATABASE_URL: "postgresql://network_service:pass@db.example.com:5432/network_staging",
    OBSERVATORY_AUDIT_DATABASE_URL: "postgresql://audit:pass@db.example.com:5432/network_staging",
    ...overrides,
  });

const settings = (overrides: Record<string, unknown> = {}) =>
  consoleSettings({ OBSERVATORY_RUNTIME_CONFIG: validRuntimeConfig(overrides), PLATFORM_ENV: "staging", BUILD_ID: SHA });

describe("apps/observatory/deploy/settings", () => {
  it("accepts externally reachable database URLs", () => {
    expect(settings().NETWORK_DATABASE_URL).toContain("db.example.com");
  });

  it("rejects a trailing-dot .railway.internal database host", () => {
    expect(() =>
      settings({ NETWORK_DATABASE_URL: "postgresql://network_service:pass@db.railway.internal.:5432/network_staging" }),
    ).toThrow(/externally reachable PostgreSQL/);
    expect(() =>
      settings({ OBSERVATORY_AUDIT_DATABASE_URL: "postgresql://audit:pass@db.railway.internal.:5432/network_staging" }),
    ).toThrow(/externally reachable PostgreSQL/);
  });

  it("rejects a hostless database URL", () => {
    expect(() => settings({ NETWORK_DATABASE_URL: "postgresql:///network_staging" })).toThrow(
      /externally reachable PostgreSQL/,
    );
  });
});
