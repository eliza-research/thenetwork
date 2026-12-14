import { describe, expect, test } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_DIR, migrations } from "../migrate.ts";

describe("db-migrations-subdirectory", () => {
  test("db-migrations-subdirectory", () => {
    expect(migrations().length).toBeGreaterThan(0);
    const probe = join(MIGRATIONS_DIR, "run325_probe_subdir");
    expect(existsSync(probe)).toBe(false);
    mkdirSync(probe);
    try { writeFileSync(join(probe, "0124_probe.sql"), "select 1;"); expect(() => migrations()).toThrow(/subdirectory/); } finally { rmSync(probe, { recursive: true, force: true }); }
  });
});
