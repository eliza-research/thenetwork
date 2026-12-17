import { describe, expect, test } from "vitest";
import { parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-affirmed", () => {
  test("eng-verdict-affirmed", () => {
    expect(parsePassVerdict("affirmed", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
