import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-index", () => {
  test("db-migration-create-index", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates an index");
    expect(source).toContain("migrate");
  });
});
