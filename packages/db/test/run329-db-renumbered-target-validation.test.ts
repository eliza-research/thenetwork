import { describe, expect, test } from "vitest";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_DIR, migrations } from "../migrate.ts";

describe("db-renumbered-target-validation", () => {
  test("db-renumbered-target-validation", () => {
    expect(migrations().length).toBeGreaterThan(0); const from = join(MIGRATIONS_DIR, "0095_matching_signup_eligibility.sql"); const to = join(MIGRATIONS_DIR, "0095_run329_renamed.sql"); expect(existsSync(from)).toBe(true); expect(existsSync(to)).toBe(false);
    renameSync(from, to); try { expect(() => migrations()).toThrow(/renumbered target/); } finally { renameSync(to, from); }
    expect(migrations().length).toBeGreaterThan(0);
  });
});
