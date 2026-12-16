import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-prohibited", () => {
  test("eng-verdict-prohibited", () => {
    expect(parsePassVerdict("prohibited", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
