import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-pgversion-symlink", () => {
  test("db-devpgup-pgversion-symlink", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("is a symlink; remove it and re-run dev-pg up");
    expect(source).toContain("initdb");
    expect(source).toContain("pgVersionIsLink");
  });
});
