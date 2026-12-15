import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-aggregate", () => {
  test("db-migration-create-aggregate", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates an aggregate"); }
    { expect(source).toContain("migrate"); }
  });
});
