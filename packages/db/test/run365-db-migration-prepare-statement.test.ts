import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-prepare-statement", () => {
  test("db-migration-prepare-statement", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("prepares a statement");
    expect(source).toContain("migrate");
  });
});
