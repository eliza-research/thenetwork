import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-pgversion-kind", () => {
  test("db-devpgup-pgversion-kind", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("statSync(pgVersion).isFile()"); expect(source).toContain("statSync(pgVersion).size === 0");
    expect(source).toContain("PG_VERSION");
  });
});
