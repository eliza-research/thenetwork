import { describe, expect, test } from "vitest";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_PG_URL, devPgUp } from "../dev-pg.ts";

describe("db-devpgup-cache-pgbindir", () => {
  test("db-devpgup-cache-pgbindir", async () => {
    const bin = (code: number) => { const dir = mkdtempSync(join(tmpdir(), "pgbin-")); writeFileSync(join(dir, "pg_isready"), `#!/bin/sh\nexit ${code}\n`); chmodSync(join(dir, "pg_isready"), 0o755); return dir; };
    process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY = "1"; process.env.PG_BIN_DIR = bin(0); expect(await devPgUp()).toBe(DEV_PG_URL);
    process.env.PG_BIN_DIR = bin(1); await expect(devPgUp()).rejects.toThrow(/Start the local test Postgres/); delete process.env.PG_BIN_DIR; delete process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY;
  });
});
