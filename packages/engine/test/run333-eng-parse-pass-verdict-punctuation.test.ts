import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-parse-pass-verdict-punctuation", () => {
  test("eng-parse-pass-verdict-punctuation", () => {
    expect(parsePassVerdict("yes.", false)).toBe("yes"); expect(parsePassVerdict("no!", false)).toBe("no");
    expect(parsePassVerdict("insufficient information.", true)).toBe("insufficient_information"); expect(parsePassVerdict("maybe.", true)).toBeUndefined();
  });
});
