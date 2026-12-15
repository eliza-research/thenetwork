import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-foreign-table", () => {
  test("db-migration-create-foreign-table", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a foreign table"); }
    { expect(source).toContain("migrate"); }
  });
});
