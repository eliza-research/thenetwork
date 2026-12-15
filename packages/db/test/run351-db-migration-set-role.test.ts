import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-set-role", () => {
  test("db-migration-set-role", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8");
    expect(source).toContain("sets the session role");
    expect(source).toContain("migrate");
    expect(source).toContain("set_config");
    expect(source).toContain("local|session");
  });
});
