import { describe, expect, test } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrationFingerprint } from "../dev-pg.ts";
import { MIGRATIONS_DIR } from "../migrate.ts";

describe("db-fingerprint-cache-stale", () => {
  test("db-fingerprint-cache-stale", () => {
    const probe = join(MIGRATIONS_DIR, "0899_run323_probe.sql");
    expect(existsSync(probe)).toBe(false);
    const before = migrationFingerprint();
    writeFileSync(probe, "select 1;\n");
    try { expect(migrationFingerprint()).not.toBe(before); } finally { rmSync(probe, { force: true }); }
    expect(migrationFingerprint()).toBe(before);
  });
});
