import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("parsePassVerdict", () => {
  test("sentence punctuation does not change the verdict", () => {
    expect(parsePassVerdict("Yes.", false)).toBe("yes");
    expect(parsePassVerdict("no!", false)).toBe("no");
    expect(parsePassVerdict("propose;", false)).toBe("yes");
    expect(parsePassVerdict("reject:", false)).toBe("no");
    expect(parsePassVerdict("insufficient information.", true)).toBe("insufficient_information");
    expect(parsePassVerdict("needs more information!", true)).toBe("insufficient_information");
  });

  test("repeated separators read as one separator", () => {
    expect(parsePassVerdict("insufficient  information", true)).toBe("insufficient_information");
    expect(parsePassVerdict("insufficient--information", true)).toBe("insufficient_information");
    expect(parsePassVerdict("needs - more - info", true)).toBe("insufficient_information");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe.", true)).toBeUndefined();
    expect(parsePassVerdict("insufficient information.", false)).toBeUndefined();
  });
});
