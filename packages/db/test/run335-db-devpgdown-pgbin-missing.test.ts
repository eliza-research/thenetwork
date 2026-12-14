import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgdown-pgbin-missing", () => {
  test("db-devpgdown-pgbin-missing", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("pgCtl = pgBin(\"pg_ctl\")");
    expect(source).toContain("devPgDown");
  });
});
