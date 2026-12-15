import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-extension", () => {
  test("db-migration-create-extension", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates an extension"); }
    { expect(source).toContain("migrate"); }
  });
});
