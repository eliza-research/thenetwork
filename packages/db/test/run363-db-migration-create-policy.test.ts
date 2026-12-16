import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-policy", () => {
  test("db-migration-create-policy", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a row security policy");
    expect(source).toContain("migrate");
  });
});
