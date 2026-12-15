import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-collation", () => {
  test("db-migration-create-collation", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a collation"); }
    { expect(source).toContain("migrate"); }
  });
});
