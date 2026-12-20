import { describe, expect, test } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const env = (origins: string) => ({
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: origins,
    NETWORK_DATABASE_URL: "postgres://db.example.com:5432/network",
    OBSERVATORY_AUDIT_DATABASE_URL: "postgres://db.example.com:5432/audit",
  }),
  PLATFORM_ENV: "production",
  BUILD_ID: "a".repeat(40),
});

describe("consoleSettings allowed origins", () => {
  test("accepts https origins the server can match, including case and a trailing slash", () => {
    expect(consoleSettings(env("https://console.example.com")).OBSERVATORY_ALLOWED_ORIGINS).toBe("https://console.example.com");
    expect(consoleSettings(env("HTTPS://Console.Example.com/, https://console.example.com:8443")).PORT).toBe("4747");
  });

  test("refuses entries that can never match an Origin header", () => {
    for (const origins of [
      "*",
      "console.example.com",
      "http://console.example.com",
      "https://console.example.com/admin",
      "https://console.example.com/?next=/",
      "https://user:pass@console.example.com",
      "https://console.example.com:443",
      "https://console.example.com, *",
      " , ",
    ]) {
      expect(() => consoleSettings(env(origins)), origins).toThrow(/OBSERVATORY_ALLOWED_ORIGINS/);
    }
  });
});
