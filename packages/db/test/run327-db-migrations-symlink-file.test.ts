import { describe, expect, test } from "vitest";
import { existsSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_DIR, migrations } from "../migrate.ts";

describe("db-migrations-symlink-file", () => {
  test("db-migrations-symlink-file", () => {
    expect(migrations().length).toBeGreaterThan(0); const probe = join(MIGRATIONS_DIR, "0135_run327_probe.sql"); expect(existsSync(probe)).toBe(false);
    symlinkSync(join(MIGRATIONS_DIR, "..", "schema.sql"), probe); try { expect(() => migrations()).toThrow(/not a regular file/); } finally { rmSync(probe, { force: true }); }
  });
});
