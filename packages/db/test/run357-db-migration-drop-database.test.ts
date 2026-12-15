import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-drop-database", () => {
  test("db-migration-drop-database", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("drops a database"); }
    { expect(source).toContain("migrate"); }
  });
});
