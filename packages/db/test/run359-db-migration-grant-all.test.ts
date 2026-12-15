import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-grant-all", () => {
  test("db-migration-grant-all", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("grants all privileges"); }
    { expect(source).toContain("migrate"); }
  });
});
