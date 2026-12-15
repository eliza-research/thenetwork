import { describe, expect, test } from "vitest";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

describe("db-migrate-transaction-control", () => {
  test("db-migrate-transaction-control", async () => {
    const file = join(MIGRATIONS_DIR, "0135_run337_commit.sql"); expect(existsSync(file)).toBe(false); writeFileSync(file, "select 1;\ncommit;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/transaction/); } finally { rmSync(file); }
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/transaction/);
    writeFileSync(file, "insert into t values (1); commit;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/transaction/); } finally { rmSync(file); } writeFileSync(file, "select 1;\nEND;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/transaction/); } finally { rmSync(file); }
  });
});
