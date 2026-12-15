import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-role", () => {
  test("db-migration-create-role", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a role"); }
    { expect(source).toContain("migrate"); }
  });
});
