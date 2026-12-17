import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-validated", () => {
  test("eng-verdict-validated", () => {
    expect(parsePassVerdict("validated", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
    expect(parsePassVerdict("not validated", false)).toBeUndefined(); expect(parsePassVerdict("validation complete", false)).toBeUndefined(); expect(parsePassVerdict("validated false", false)).toBeUndefined(); expect(parsePassVerdict(" Validated ", false)).toBe("yes"); expect(parsePassVerdict("reject", false)).toBe("no");
  });
});
