import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-type", () => {
  test("db-migration-create-type", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a type");
    expect(source).toContain("migrate");
  });
});
