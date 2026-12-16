import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-sequence", () => {
  test("db-migration-create-sequence", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a sequence");
    expect(source).toContain("migrate");
  });
});
