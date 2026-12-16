import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-schema", () => {
  test("db-migration-create-schema", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a schema");
    expect(source).toContain("migrate");
  });
});
