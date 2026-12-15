import { describe, expect, test } from "vitest";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

describe("db-migrate-vacuum-database", () => {
  test("db-migrate-vacuum-database", async () => {
    const file = join(MIGRATIONS_DIR, "0135_run337_vacuum.sql"); expect(existsSync(file)).toBe(false); writeFileSync(file, "vacuum analyze;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/transaction/); } finally { rmSync(file); }
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/transaction/);
    writeFileSync(file, "select 1; vacuum;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/transaction/); } finally { rmSync(file); } writeFileSync(file, "create index concurrently idx on t(x);\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/transaction/); } finally { rmSync(file); }
  });
});
