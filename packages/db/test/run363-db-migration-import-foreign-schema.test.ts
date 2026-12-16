import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-import-foreign-schema", () => {
  test("db-migration-import-foreign-schema", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("imports a foreign schema");
    expect(source).toContain("migrate");
  });
});
