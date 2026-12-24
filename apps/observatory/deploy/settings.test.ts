import { describe, expect, it } from "vitest";
import { consoleSettings } from "./settings.ts";

const SHA = "a".repeat(40);
const db = "postgres://console_shared:x@db.example.com:5432/network";
const good = {
  PLATFORM_ENV: "production",
  NETWORK_DATABASE_URL: db,
  OBSERVATORY_AUDIT_DATABASE_URL: db,
  OBSERVATORY_ALLOWED_ORIGINS: "https://console.ntwrk.party",
  OBSERVATORY_TRUST_CF_ACCESS: "1",
  OBSERVATORY_CF_ACCESS_TEAM: "team",
  OBSERVATORY_CF_ACCESS_AUD: "aud",
};
const deploy = (config: Record<string, unknown>) =>
  consoleSettings({ OBSERVATORY_RUNTIME_CONFIG: JSON.stringify(config), PLATFORM_ENV: "production", BUILD_ID: SHA });

describe("apps/observatory/deploy/settings", () => {
  it("accepts externally reachable database URLs, including a trailing-dot FQDN", () => {
    expect(deploy(good).NETWORK_DATABASE_URL).toBe(db);
    expect(deploy({ ...good, NETWORK_DATABASE_URL: "postgres://u:p@db.example.com.:5432/n" }).PORT).toBe("4747");
  });

  it("accepts a numeric external database host", () => {
    expect(deploy({ ...good, NETWORK_DATABASE_URL: "postgres://u:p@134744072:5432/n" }).NETWORK_DATABASE_URL)
      .toBe("postgres://u:p@134744072:5432/n");
  });

  it("rejects internal, loopback and hostless database URLs however they are spelled", () => {
    for (const url of [
      "postgres://u:p@postgres.railway.internal:5432/n",
      // A trailing dot is the same host to DNS, so it must not slip past the suffix check.
      "postgres://u:p@postgres.railway.internal.:5432/n",
      "postgres://u:p@railway.internal:5432/n",
      "postgres://u:p@railway.internal.:5432/n",
      "postgres://u:p@localhost:5432/n",
      "postgres://u:p@localhost.:5432/n",
      "postgres://u:p@127.0.0.1:5432/n",
      "postgres://u:p@[::1]:5432/n",
      // IPv4-mapped loopback and inet_aton spellings of 127.0.0.1: the postgres:
      // scheme is non-special, so the URL parser leaves these un-normalized.
      "postgres://u:p@[::ffff:127.0.0.1]:5432/n",
      "postgres://u:p@[::ffff:7f00:1]:5432/n",
      "postgres://u:p@2130706433:5432/n",
      "postgres://u:p@0x7f000001:5432/n",
      "postgres://u:p@017700000001:5432/n",
      "postgres://u:p@127.1:5432/n",
      "postgres://u:p@0x7f.1:5432/n",
      "postgres://u:p@0177.1:5432/n",
      "postgres://u:p@0:5432/n",
      "postgres:///n",
    ]) {
      expect(() => deploy({ ...good, NETWORK_DATABASE_URL: url }), url).toThrow(/externally reachable PostgreSQL/);
    }
    expect(() => deploy({ ...good, OBSERVATORY_AUDIT_DATABASE_URL: "postgres://u:p@db.railway.internal.:5432/n" }))
      .toThrow(/OBSERVATORY_AUDIT_DATABASE_URL must be externally reachable PostgreSQL/);
  });
});
