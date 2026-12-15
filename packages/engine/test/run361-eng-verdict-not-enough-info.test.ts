import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-not-enough-info", () => {
  test("eng-verdict-not-enough-info", () => {
    expect(parsePassVerdict("not enough info", true)).toBe("insufficient_information");
    expect(parsePassVerdict("not enough info", false)).toBeUndefined();
  });
});
