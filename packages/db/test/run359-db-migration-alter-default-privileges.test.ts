import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-alter-default-privileges", () => {
  test("db-migration-alter-default-privileges", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("alters default privileges"); }
    { expect(source).toContain("migrate"); }
  });
});
