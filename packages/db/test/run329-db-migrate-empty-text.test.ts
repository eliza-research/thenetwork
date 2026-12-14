import { describe, expect, test } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_DIR, migrate } from "../migrate.ts";

describe("db-migrate-empty-text", () => {
  test("db-migrate-empty-text", async () => {
    const probe = join(MIGRATIONS_DIR, "0135_run329_empty.sql"); expect(existsSync(probe)).toBe(false); writeFileSync(probe, "");
    try { await expect(migrate("postgres://localhost:1/db")).rejects.toThrow(/empty/); } finally { rmSync(probe, { force: true }); }
    await expect(migrate("postgres://localhost:1/db")).rejects.not.toThrow(/is empty/);
  });
});
