import { describe, expect, test } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";

describe("db-migrate-nul-text", () => {
  test("db-migrate-nul-text", async () => {
    const file = join(MIGRATIONS_DIR, "0135_run331_nul.sql"); expect(existsSync(file)).toBe(false); writeFileSync(file, "select 1;\0\n"); try { await expect(migrate("postgres://localhost:1/db")).rejects.toThrow(/NUL/); } finally { rmSync(file, { force: true }); }
    await expect(migrate("postgres://localhost:1/db")).rejects.not.toThrow(/NUL/);
  });
});
