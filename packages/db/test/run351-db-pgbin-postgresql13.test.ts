import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-pgbin-postgresql13", () => {
  test("db-pgbin-postgresql13", () => {
    { const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("[\"18\", \"17\", \"16\", \"15\", \"14\", \"13\"]"); }
    { expect(source).toContain("pgBin"); }
  });
});
