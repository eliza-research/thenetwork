import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-bigintarray-null-entry", () => {
  test("notify-pg-bigintarray-null-entry", () => {
    const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("filter(s => /^\\d+$/.test(s))");
    expect(source).toContain("bigintArray");
  });
});
