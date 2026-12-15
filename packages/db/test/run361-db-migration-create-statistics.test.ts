import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-statistics", () => {
  test("db-migration-create-statistics", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates extended statistics"); }
    { expect(source).toContain("migrate"); }
  });
});
