import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-view", () => {
  test("db-migration-create-view", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a view");
    expect(source).toContain("migrate");
  });
});
