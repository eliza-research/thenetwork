import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-user-mapping", () => {
  test("db-migration-create-user-mapping", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a user mapping"); }
    { expect(source).toContain("migrate"); }
  });
});
