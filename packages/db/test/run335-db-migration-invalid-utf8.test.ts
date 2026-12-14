import { describe, expect, test } from "vitest";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

describe("db-migration-invalid-utf8", () => {
  test("db-migration-invalid-utf8", async () => {
    const file = join(MIGRATIONS_DIR, "0135_run335_utf8.sql"); expect(existsSync(file)).toBe(false); writeFileSync(file, Buffer.from([0x73, 0x65, 0x6c, 0x65, 0x63, 0x74, 0x20, 0xff, 0x3b])); try { await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow(/UTF-8/); } finally { rmSync(file); }
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/UTF-8/);
  });
});
