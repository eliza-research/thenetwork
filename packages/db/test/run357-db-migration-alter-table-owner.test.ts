import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-alter-table-owner", () => {
  test("db-migration-alter-table-owner", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("changes a table owner"); }
    { expect(source).toContain("migrate"); }
  });
});
