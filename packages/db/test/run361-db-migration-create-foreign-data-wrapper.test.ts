import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-foreign-data-wrapper", () => {
  test("db-migration-create-foreign-data-wrapper", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a foreign data wrapper"); }
    { expect(source).toContain("migrate"); }
  });
});
