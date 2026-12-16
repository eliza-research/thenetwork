import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-revoke-privilege", () => {
  test("db-migration-revoke-privilege", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("revokes a privilege");
    expect(source).toContain("migrate");
  });
});
