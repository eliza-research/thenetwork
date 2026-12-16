import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-lock-table", () => {
  test("db-migration-lock-table", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("locks a table");
    expect(source).toContain("migrate");
  });
});
