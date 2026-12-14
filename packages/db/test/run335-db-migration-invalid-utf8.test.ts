import { describe, expect, test } from "vitest";
import { assertMigrationsUtf8, migrate } from "../migrate.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-migration-invalid-utf8", () => {
  test("db-migration-invalid-utf8", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run335-utf8-")); const file = join(dir, "0135_run335_utf8.sql"); writeFileSync(file, Buffer.from([0x73, 0x65, 0x6c, 0x65, 0x63, 0x74, 0x20, 0xff, 0x3b])); try { expect(() => assertMigrationsUtf8([{ id: "0135_run335_utf8", file, repeatable: false }])).toThrow(/UTF-8/); writeFileSync(file, "select 1;\n"); expect(() => assertMigrationsUtf8([{ id: "0135_run335_utf8", file, repeatable: false }])).not.toThrow(); } finally { rmSync(dir, { recursive: true, force: true }); }
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/UTF-8/);
  });
});
