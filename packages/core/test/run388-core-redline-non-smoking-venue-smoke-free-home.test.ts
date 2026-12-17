import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-non-smoking-venue-smoke-free-home", () => {
  test("core-redline-non-smoking-venue-smoke-free-home", () => {
    expect(extractMemberRedLines([], ["non_smoking_venue"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["smoke_free_home"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false);
  });
});
