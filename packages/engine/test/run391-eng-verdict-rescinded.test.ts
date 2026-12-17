import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-rescinded", () => {
  test("eng-verdict-rescinded", () => {
    expect(parsePassVerdict("rescinded", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
