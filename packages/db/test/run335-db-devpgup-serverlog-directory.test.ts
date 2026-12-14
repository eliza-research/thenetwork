import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-devpgup-serverlog-directory", () => {
  test("db-devpgup-serverlog-directory", () => {
    const source = readFileSync(new URL("../dev-pg.ts", import.meta.url), "utf8"); expect(source).toContain("exists and is not a file; remove it");
    expect(source).toContain("server.log");
  });
});
