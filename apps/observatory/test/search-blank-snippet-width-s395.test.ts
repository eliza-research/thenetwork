import { describe, expect, test } from "vitest";
import { searchPattern, snippet } from "../src/sources/source.ts";

describe("observatory search helpers", () => {
  test("a blank query matches nothing instead of everything", () => {
    for (const q of ["", "   ", "\t\n"]) {
      expect(searchPattern(q).test("any member or message")).toBe(false);
      expect(searchPattern(q).test("")).toBe(false);
    }
    expect(searchPattern(" Maya ").test("maya rose")).toBe(true);
    expect(searchPattern("a.b").test("axb")).toBe(false);
  });

  test("a non-finite or negative snippet width keeps the match in the default window", () => {
    const text = `${"x".repeat(100)}needle${"y".repeat(100)}`;
    for (const width of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      const out = snippet(text, /needle/, width);
      expect(out).toContain("needle");
      expect(out.startsWith("…")).toBe(true);
      expect(out.endsWith("…")).toBe(true);
    }
    expect(snippet("a needle here", /needle/, 2)).toBe("a needle h…");
    expect(snippet("no match here", /needle/, Number.NaN)).toBe("no match here");
  });
});
