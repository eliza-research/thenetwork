import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-pgbin-postgres-app", () => {
  test("db-pgbin-postgres-app", () => {
    { const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("/Applications/Postgres.app/Contents/Versions/latest/bin"); }
    { expect(source).toContain("pgBin"); }
  });
});
