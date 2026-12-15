import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-alter-system", () => {
  test("db-migration-alter-system", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("alters system settings"); }
    { expect(source).toContain("migrate"); }
  });
});
