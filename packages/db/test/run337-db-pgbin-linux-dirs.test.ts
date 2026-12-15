import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-pgbin-linux-dirs", () => {
  test("db-pgbin-linux-dirs", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("/usr/lib/postgresql/");
    expect(source).toContain("pgBin");
    expect(source).toContain('["18", "17", "16", "15"]');
  });
});
