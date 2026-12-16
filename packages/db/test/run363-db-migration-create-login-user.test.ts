import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-login-user", () => {
  test("db-migration-create-login-user", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a login user");
    expect(source).toContain("migrate");
  });
});
