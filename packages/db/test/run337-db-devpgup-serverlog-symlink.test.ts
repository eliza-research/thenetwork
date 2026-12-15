import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-serverlog-symlink", () => {
  test("db-devpgup-serverlog-symlink", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("server.log is a symlink");
    expect(source).toContain("pg_ctl");
    expect(source).toContain("lstatSync(serverLog).isSymbolicLink()");
  });
});
