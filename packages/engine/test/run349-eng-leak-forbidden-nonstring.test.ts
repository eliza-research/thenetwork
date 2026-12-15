import { describe, expect, test } from "vitest";
import { leaksMemberFacing } from "../src/judgeCommon.ts";

describe("eng-leak-forbidden-nonstring", () => {
  test("eng-leak-forbidden-nonstring", () => {
    expect(leaksMemberFacing("hello there", new Set(), [42 as never])).toBe(false);
    expect(leaksMemberFacing("hello there", new Set(), ["hello"])).toBe(true);
  });
});
