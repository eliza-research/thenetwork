import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-text-search-dictionary", () => {
  test("db-migration-create-text-search-dictionary", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a text search dictionary"); }
    { expect(source).toContain("migrate"); }
  });
});
