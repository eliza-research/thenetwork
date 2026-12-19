import { describe, expect, it } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const env = (databaseUrl: string) => ({
  PLATFORM_ENV: "production",
  BUILD_ID: "a".repeat(40),
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example",
    NETWORK_DATABASE_URL: databaseUrl,
    OBSERVATORY_AUDIT_DATABASE_URL: "postgres://u:p@audit.example.com/audit",
  }),
});

describe("consoleSettings database host", () => {
  it.each([
    "postgres://u:p@localhost/main",
    "postgres://u:p@app.localhost/main",
    "postgres://u:p@LOCALHOST./main",
    "postgres://u:p@127.0.0.2/main",
    "postgres://u:p@127.1/main",
    "postgres://u:p@[::1]/main",
    "postgres://u:p@0.0.0.0/main",
  ])("refuses the loopback database host in %s", (url) => {
    expect(() => consoleSettings(env(url))).toThrow(/externally reachable/);
  });

  it("still accepts an externally reachable database host", () => {
    expect(consoleSettings(env("postgres://u:p@db.example.com/main")).NETWORK_DATABASE_URL)
      .toContain("db.example.com");
  });
});
