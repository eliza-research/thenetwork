import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-yeah-nope", () => {
  test("eng-verdict-yeah-nope", () => {
    expect(parsePassVerdict("yeah", false)).toBe("yes");
    expect(parsePassVerdict("nope", false)).toBe("no");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
