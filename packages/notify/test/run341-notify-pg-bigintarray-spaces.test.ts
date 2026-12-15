import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-bigintarray-spaces", () => {
  test("notify-pg-bigintarray-spaces", () => {
    const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain(".map(s => String(s).trim())");
    expect(source).toContain("bigintArray");
  });
});
