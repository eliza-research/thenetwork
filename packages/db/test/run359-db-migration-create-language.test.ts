import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-language", () => {
  test("db-migration-create-language", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a procedural language"); }
    { expect(source).toContain("migrate"); }
  });
});
