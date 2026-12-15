import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-alter-database", () => {
  test("db-migration-alter-database", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("alters database settings"); }
    { expect(source).toContain("migrate"); }
  });
});
