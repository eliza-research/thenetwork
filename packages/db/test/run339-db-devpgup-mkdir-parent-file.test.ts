import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-mkdir-parent-file", () => {
  test("db-devpgup-mkdir-parent-file", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("cannot be created; check OBSERVATORY_PG_DIR");
    expect(source).toContain("devPgUp");
    expect(source).toContain("{ cause: error }");
  });
});
