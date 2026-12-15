import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgdown-wait-stop", () => {
  test("db-devpgdown-wait-stop", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("\"-w\", \"stop\"");
    expect(source).toContain("devPgDown");
  });
});
