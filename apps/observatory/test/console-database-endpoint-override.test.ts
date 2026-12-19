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

test("a console database URL cannot hide its endpoint behind an override or a host list", () => {
  // libpq honours ?host= / ?hostaddr= / ?service= over the URL hostname, and a
  // comma-separated hostname is a multi-host failover list: either would let an
  // externally-named URL reach the internal server the settings check refuses.
  for (const url of [
    "postgres://ext.example/db?host=db.railway.internal",
    "postgres://ext.example/db?hostaddr=10.0.0.1",
    "postgres://ext.example/db?service=internal",
    "postgres://db.railway.internal,ext.example/db",
  ]) expect(() => consoleSettings(envWith(url))).toThrow("without endpoint overrides");
  // Ordinary connection parameters stay allowed.
  expect(consoleSettings(envWith("postgres://ext.example/db?sslmode=require")).NETWORK_DATABASE_URL)
    .toBe("postgres://ext.example/db?sslmode=require");
});
