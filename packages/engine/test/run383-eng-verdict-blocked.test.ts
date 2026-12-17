import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-blocked", () => {
  test("eng-verdict-blocked", () => {
    expect(parsePassVerdict("blocked", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
    expect(parsePassVerdict("blocked", true)).toBe("insufficient_information");
    expect(parsePassVerdict("no", true)).toBe("no");
  });
});
