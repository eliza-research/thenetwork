import { describe, expect, it } from "vitest";
import { backendSettings } from "./settings.ts";

const SHA = "434d0a30fee38bb3c1e115b59b68ccd27871f210";

const validRuntimeConfig = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    PLATFORM_ENV: "staging",
    NETWORK_DATABASE_URL: "postgresql://network_service:pass@db.example.com:5432/network_staging?sslmode=require",
    MIGRATION_DATABASE_URL: "postgresql://postgres:pass@db.example.com:5432/network_staging?sslmode=require",
    NETWORK_CHANNEL: "eliza_cloud",
    RAILWAY_PUBLIC_DOMAIN: "old.up.railway.app",
    ...overrides,
  });

describe("apps/backend/deploy/settings", () => {
  it("parses valid staging settings, strips RAILWAY_* keys, and enforces container defaults", () => {
    const out = backendSettings({
      BACKEND_RUNTIME_CONFIG: validRuntimeConfig(),
      PLATFORM_ENV: "staging",
      BUILD_ID: SHA,
    });
    expect(out.PLATFORM_ENV).toBe("staging");
    expect(out.NODE_ENV).toBe("production");
    expect(out.HOST).toBe("0.0.0.0");
    expect(out.PORT).toBe("8790");
    expect(out.BUILD_ID).toBe(SHA);
    expect(out.RAILWAY_PUBLIC_DOMAIN).toBeUndefined();
    expect(out.NETWORK_CHANNEL).toBe("eliza_cloud");
  });

  it("rejects .railway.internal database URLs", () => {
    expect(() =>
      backendSettings({
        BACKEND_RUNTIME_CONFIG: validRuntimeConfig({
          NETWORK_DATABASE_URL: "postgresql://u:p@postgres.railway.internal:5432/network_staging",
        }),
        PLATFORM_ENV: "staging",
        BUILD_ID: SHA,
      }),
    ).toThrow(/externally reachable PostgreSQL/);

    expect(() =>
      backendSettings({
        BACKEND_RUNTIME_CONFIG: validRuntimeConfig({
          NETWORK_SERVICE_AUDIT_DATABASE_URL: "postgresql://u:p@postgres.railway.internal:5432/network_staging",
        }),
        PLATFORM_ENV: "staging",
        BUILD_ID: SHA,
      }),
    ).toThrow(/externally reachable PostgreSQL/);
  });

  it("rejects mismatched PLATFORM_ENV or invalid BUILD_ID", () => {
    expect(() =>
      backendSettings({
        BACKEND_RUNTIME_CONFIG: validRuntimeConfig({ PLATFORM_ENV: "production" }),
        PLATFORM_ENV: "staging",
        BUILD_ID: SHA,
      }),
    ).toThrow(/environment does not match/);

    expect(() =>
      backendSettings({
        BACKEND_RUNTIME_CONFIG: validRuntimeConfig(),
        PLATFORM_ENV: "staging",
        BUILD_ID: "not-a-sha",
      }),
    ).toThrow(/BUILD_ID/);
  });

  it("rejects trailing-dot .railway.internal, loopback/empty hosts, whitespace DB URLs, and prototype keys", () => {
    for (const badUrl of [
      "postgresql://u:p@postgres.railway.internal.:5432/network_staging",
      "postgresql://u:p@localhost:5432/network_staging",
      "postgresql://u:p@127.0.0.1:5432/network_staging",
      "postgresql://u:p@[::1]:5432/network_staging",
      "postgresql://u:p@0.0.0.0:5432/network_staging",
      "postgresql://u:p@0.0.0.1:5432/network_staging",
      "postgresql://u:p@[::ffff:0:1]:5432/network_staging",
      "postgresql://u:p@[::ffff:127.0.0.1]:5432/network_staging",
      "postgresql://u:p@[::ffff:7f00:1]:5432/network_staging",
      "postgresql://u:p@[0:0:0:0:0:ffff:127.0.0.1]:5432/network_staging",
      "postgresql://u:p@[::ffff:0.0.0.0]:5432/network_staging",
      "postgresql://u:p@0177.0.0.1:5432/network_staging",
      "postgresql://u:p@2130706433:5432/network_staging",
      "postgresql://u:p@0x7f000001:5432/network_staging",
      "postgresql://u:p@127.1:5432/network_staging",
      "postgresql://u:p@0:5432/network_staging",
      "postgresql:///network_staging",
    ]) {
      expect(() =>
        backendSettings({
          BACKEND_RUNTIME_CONFIG: validRuntimeConfig({ NETWORK_DATABASE_URL: badUrl }),
          PLATFORM_ENV: "staging",
          BUILD_ID: SHA,
        }),
      ).toThrow(/externally reachable PostgreSQL/);
    }

    expect(() =>
      backendSettings({
        BACKEND_RUNTIME_CONFIG: validRuntimeConfig({ NETWORK_DATABASE_URL: "   " }),
        PLATFORM_ENV: "staging",
        BUILD_ID: SHA,
      }),
    ).toThrow(/NETWORK_DATABASE_URL is required/);

    expect(() =>
      backendSettings({
        BACKEND_RUNTIME_CONFIG: '{"PLATFORM_ENV":"staging","NETWORK_DATABASE_URL":"postgresql://u:p@db.example.com:5432/db","__proto__":"polluted"}',
        PLATFORM_ENV: "staging",
        BUILD_ID: SHA,
      }),
    ).toThrow(/Invalid backend setting key/);
  });
});
