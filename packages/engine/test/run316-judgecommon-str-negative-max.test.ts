import { describe, expect, test } from "vitest";
import { str } from "../src/judgeCommon.ts";

describe("judgecommon-str-negative-max", () => {
  test("judgecommon-str-negative-max", () => {
    expect(str("hello", -1)).toBe("");
    expect(str("hello", 3)).toBe("hel");
  });
});
