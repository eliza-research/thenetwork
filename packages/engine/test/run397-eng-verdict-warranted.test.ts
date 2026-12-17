import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-warranted", () => {
  test("eng-verdict-warranted", () => {
    expect(parsePassVerdict("warranted", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
