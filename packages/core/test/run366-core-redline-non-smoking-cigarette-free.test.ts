import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-non-smoking-cigarette-free", () => {
  test("core-redline-non-smoking-cigarette-free", () => {
    expect(extractMemberRedLines([], ["non_smoking"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["cigarette_free"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
