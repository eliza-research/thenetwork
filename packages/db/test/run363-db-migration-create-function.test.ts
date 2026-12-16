import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-function", () => {
  test("db-migration-create-function", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a function");
    expect(source).toContain("migrate");
  });
});
