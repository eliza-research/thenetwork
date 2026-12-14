import { describe, expect, test } from "vitest";
import { str } from "../src/judgeCommon.ts";

describe("eng-str-surrogate-cap", () => {
  test("eng-str-surrogate-cap", () => {
    expect(str("a\u{1F600}b", 2)).toBe("a\u{1F600}");
    expect(str("  hello  ", 3)).toBe("hel"); expect(str(42)).toBe("");
  });
});
