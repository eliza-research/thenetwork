import { describe, expect, test } from "vitest";
import { restore } from "./restore.ts";

// spec/databaseRestore.md: "Each connection URL specifies one host, port and database without
// alternate endpoint settings." A ?database= query parameter is read by the SQL client (it
// overrides the pathname database) but ignored by pgEnv/libpq, so the SQL checks and privacy
// replay would run against a different database than pg_restore. Managed PITR must refuse it
// before any connection, on both URLs.
describe("managed PITR refuses a ?database= endpoint override", () => {
  const base = { db: "restore_drill_test", dir: "/nonexistent", keepPrivileges: true, managedPitr: true } as const;
  test("serverUrl with ?database= is refused", async () => {
    await expect(restore({ ...base, serverUrl: "postgres://u@recovered.example.com:5432/postgres?database=production", replayFrom: "postgres://u@original.example.com:5432/app" }))
      .rejects.toThrow(/without endpoint overrides/);
  });
  test("replayFrom with ?database= is refused", async () => {
    await expect(restore({ ...base, serverUrl: "postgres://u@recovered.example.com:5432/postgres", replayFrom: "postgres://u@original.example.com:5432/app?database=other" }))
      .rejects.toThrow(/without endpoint overrides/);
  });
});
