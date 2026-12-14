import { describe, expect, it } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const env = (url: string) => ({
  PLATFORM_ENV: "production", BUILD_ID: "a".repeat(40),
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production", OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team", OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example",
    NETWORK_DATABASE_URL: url, OBSERVATORY_AUDIT_DATABASE_URL: "postgres://u:p@db.example/audit",
  }),
});
describe("consoleSettings database host", () => {
  it("accepts an externally reachable database", () => {
    expect(consoleSettings(env("postgres://u:p@db.example/main")).NETWORK_DATABASE_URL).toContain("db.example");
  });
  it("refuses a Railway-internal host stated with a trailing dot", () => {
    expect(() => consoleSettings(env("postgres://u:p@db.railway.internal./main"))).toThrow("externally reachable");
    expect(() => consoleSettings(env("postgres://u:p@railway.internal/main"))).toThrow("externally reachable");
  });
});
