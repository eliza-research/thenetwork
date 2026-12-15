import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-loopback-zero-host", () => {
  test("db-loopback-zero-host", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("\"0.0.0.0\"");
    expect(source).toContain("LOOPBACK");
    expect(source).toContain("\"[::]\"");
  });
});
