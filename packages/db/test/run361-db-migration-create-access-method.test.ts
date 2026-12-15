import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-access-method", () => {
  test("db-migration-create-access-method", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates an access method"); }
    { expect(source).toContain("migrate"); }
  });
});
