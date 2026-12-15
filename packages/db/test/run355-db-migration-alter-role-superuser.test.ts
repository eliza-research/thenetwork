import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-alter-role-superuser", () => {
  test("db-migration-alter-role-superuser", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("makes a role superuser"); }
    { expect(source).toContain("migrate"); }
  });
});
