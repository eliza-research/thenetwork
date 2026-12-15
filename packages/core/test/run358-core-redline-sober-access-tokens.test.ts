import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sober-access-tokens", () => {
  test("core-redline-sober-access-tokens", () => {
    { expect(extractMemberRedLines([], ["teetotal"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["step_free"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["no_stairs"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["non_smoking"]).smokeFree).toBe(true); }
    { expect(extractMemberRedLines([], ["sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false); }
  });
});
