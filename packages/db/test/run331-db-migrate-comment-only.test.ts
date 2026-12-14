import { describe, expect, test } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrate, MIGRATIONS_DIR } from "../migrate.ts";

describe("db-migrate-comment-only", () => {
  test("db-migrate-comment-only", async () => {
    const file = join(MIGRATIONS_DIR, "0135_run331_comment.sql"); expect(existsSync(file)).toBe(false); writeFileSync(file, "-- nothing here\n/* still nothing */\n"); try { await expect(migrate("postgres://localhost:1/db")).rejects.toThrow(/empty/); } finally { rmSync(file, { force: true }); }
    writeFileSync(file, "/* outer /* inner */ still comment */\n"); try { await expect(migrate("postgres://localhost:1/db")).rejects.toThrow(/empty/); } finally { rmSync(file, { force: true }); }
    writeFileSync(file, "-- /*\nSELECT 1;\n-- */\n"); try { await expect(migrate("postgres://localhost:1/db")).rejects.not.toThrow(/empty/); } finally { rmSync(file, { force: true }); }
    await expect(migrate("postgres://localhost:1/db")).rejects.not.toThrow(/empty/);
  });
});
