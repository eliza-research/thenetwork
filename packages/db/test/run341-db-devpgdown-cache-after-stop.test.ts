import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgdown-cache-after-stop", () => {
  test("db-devpgdown-cache-after-stop", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("if (ready !== 0) devPgUpCache = undefined");
    expect(source).toContain("devPgDown");
  });
});
