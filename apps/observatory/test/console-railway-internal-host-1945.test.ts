import { expect, test } from "vitest";
import { consoleSettings } from "../deploy/settings.ts";

const envWith = (databaseUrl: string) => ({
  PLATFORM_ENV: "production",
  BUILD_ID: "a".repeat(40),
  OBSERVATORY_RUNTIME_CONFIG: JSON.stringify({
    PLATFORM_ENV: "production",
    OBSERVATORY_TRUST_CF_ACCESS: "1",
    OBSERVATORY_CF_ACCESS_TEAM: "team",
    OBSERVATORY_CF_ACCESS_AUD: "aud",
    OBSERVATORY_ALLOWED_ORIGINS: "https://console.example",
    NETWORK_DATABASE_URL: databaseUrl,
    OBSERVATORY_AUDIT_DATABASE_URL: "postgres://audit.example/db",
  }),
});

test("Railway-internal database hosts are refused in every spelling", () => {
  expect(() => consoleSettings(envWith("postgres://db.railway.internal/db"))).toThrow("externally reachable");
  expect(() => consoleSettings(envWith("postgres://db.railway.internal./db"))).toThrow("externally reachable");
  expect(() => consoleSettings(envWith("postgres://railway.internal/db"))).toThrow("externally reachable");
  expect(consoleSettings(envWith("postgres://db.example/db")).NETWORK_DATABASE_URL).toBe("postgres://db.example/db");
});
