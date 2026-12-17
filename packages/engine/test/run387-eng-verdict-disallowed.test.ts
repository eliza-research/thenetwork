import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-disallowed", () => {
  test("eng-verdict-disallowed", () => {
    expect(parsePassVerdict("disallowed", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
