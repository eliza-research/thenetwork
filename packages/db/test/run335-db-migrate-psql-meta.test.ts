import { describe, expect, test } from "vitest";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

describe("db-migrate-psql-meta", () => {
  test("db-migrate-psql-meta", async () => {
    const file = join(MIGRATIONS_DIR, "0135_run335_meta.sql"); expect(existsSync(file)).toBe(false); writeFileSync(file, "\\set ON_ERROR_STOP on\nselect 1;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/psql meta/); } finally { rmSync(file); }
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/psql meta/);
  });
});
