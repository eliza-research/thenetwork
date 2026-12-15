import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-bigintarray-quoted-entry", () => {
  test("notify-pg-bigintarray-quoted-entry", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("x !== \"NULL\""); }
    { expect(source).toContain("bigintArray"); }
  });
});
