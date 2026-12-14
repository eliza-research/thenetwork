import { expect, test } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const env = (databaseUrl: string) => ({
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example",
    NETWORK_DATABASE_URL: databaseUrl,
    OBSERVATORY_AUDIT_DATABASE_URL: "postgres://u:p@audit.example/db",
  }),
  PLATFORM_ENV: "production",
  BUILD_ID: "a".repeat(40),
});

test("a trailing-dot Railway internal database host is still refused", () => {
  expect(() => consoleSettings(env("postgres://u:p@db.railway.internal./db"))).toThrow(/externally reachable/);
  expect(() => consoleSettings(env("postgres://u:p@railway.internal./db"))).toThrow(/externally reachable/);
  expect(() => consoleSettings(env("postgres://u:p@db.railway.internal/db"))).toThrow(/externally reachable/);
});

test("an external database host still passes, trailing dot included", () => {
  expect(consoleSettings(env("postgres://u:p@db.example.com/db")).NETWORK_DATABASE_URL).toContain("db.example.com");
  expect(consoleSettings(env("postgres://u:p@db.example.com./db")).NETWORK_DATABASE_URL).toContain("db.example.com.");
  expect(consoleSettings(env("postgres://u:p@notrailway.internal.example/db")).NETWORK_DATABASE_URL).toContain("notrailway");
});
