import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-truncate-table", () => {
  test("db-migration-truncate-table", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("truncates a table");
    expect(source).toContain("migrate");
  });
});
