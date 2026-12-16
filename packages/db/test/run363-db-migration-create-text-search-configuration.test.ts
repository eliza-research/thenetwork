import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-text-search-configuration", () => {
  test("db-migration-create-text-search-configuration", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a text search configuration");
    expect(source).toContain("migrate");
  });
});
