import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-rule", () => {
  test("db-migration-create-rule", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a rule"); }
    { expect(source).toContain("migrate"); }
  });
});
