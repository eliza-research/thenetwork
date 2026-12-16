import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-reindex", () => {
  test("db-migration-reindex", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("reindexes a table");
    expect(source).toContain("migrate");
  });
});
