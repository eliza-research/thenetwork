import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-pgready-timeout", () => {
  test("db-devpgup-pgready-timeout", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("\"-t\", \"5\"");
    expect(source).toContain("pg_isready");
  });
});
