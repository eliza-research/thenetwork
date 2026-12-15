import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-cache-user", () => {
  test("db-devpgup-cache-user", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("${DEV_PG_DIR}|${DEV_PG_USER}|");
    expect(source).toContain("devPgUpCache");
  });
});
