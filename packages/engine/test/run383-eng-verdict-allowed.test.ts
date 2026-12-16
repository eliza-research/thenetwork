import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-allowed", () => {
  test("eng-verdict-allowed", () => {
    expect(parsePassVerdict("allowed", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
