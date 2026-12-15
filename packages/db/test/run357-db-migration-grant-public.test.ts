import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-grant-public", () => {
  test("db-migration-grant-public", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("grants privileges to public"); }
    { expect(source).toContain("migrate"); }
  });
});
