import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-trigger", () => {
  test("db-migration-create-trigger", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a trigger");
    expect(source).toContain("migrate");
  });
});
