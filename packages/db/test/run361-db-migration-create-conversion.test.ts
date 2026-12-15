import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-conversion", () => {
  test("db-migration-create-conversion", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a conversion"); }
    { expect(source).toContain("migrate"); }
  });
});
