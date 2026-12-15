import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-approved-declined", () => {
  test("eng-verdict-approved-declined", () => {
    expect(parsePassVerdict("Approved.", false)).toBe("yes");
    expect(parsePassVerdict("declined", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
