import { describe, expect, test } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";

describe("db-migrate-concurrent-index", () => {
  test("db-migrate-concurrent-index", async () => {
    const probe = join(MIGRATIONS_DIR, "0135_run333_concurrent.sql"); expect(existsSync(probe)).toBe(false); writeFileSync(probe, "create index concurrently run333_probe_idx on public.__migrations (id);\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/concurrently/); } finally { rmSync(probe, { force: true }); }
    writeFileSync(probe, "REINDEX INDEX CONCURRENTLY run333_probe_idx;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/concurrently/); } finally { rmSync(probe, { force: true }); } writeFileSync(probe, "REINDEX (CONCURRENTLY) INDEX run333_probe_idx;\n"); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/concurrently/); } finally { rmSync(probe, { force: true }); } await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/concurrently/);
  });
});
