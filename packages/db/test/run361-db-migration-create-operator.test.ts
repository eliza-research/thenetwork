import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-operator", () => {
  test("db-migration-create-operator", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates an operator"); }
    { expect(source).toContain("migrate"); }
  });
});
