import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-pgbin-intel-homebrew", () => {
  test("db-pgbin-intel-homebrew", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("/usr/local/opt/postgresql@");
    expect(source).toContain("pgBin");
  });
});
