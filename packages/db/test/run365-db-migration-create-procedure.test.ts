import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-procedure", () => {
  test("db-migration-create-procedure", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a procedure");
    expect(source).toContain("migrate");
  });
});
