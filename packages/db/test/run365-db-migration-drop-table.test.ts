import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-drop-table", () => {
  test("db-migration-drop-table", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("drops a table");
    expect(source).toContain("migrate");
  });
});
