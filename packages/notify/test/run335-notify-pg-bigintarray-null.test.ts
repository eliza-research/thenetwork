import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-bigintarray-null", () => {
  test("notify-pg-bigintarray-null", () => {
    const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("v == null ? []"); expect(source).toContain("/^\\d+$/");
    expect(source).toContain("bigintArray");
  });
});
