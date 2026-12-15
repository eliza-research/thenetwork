import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-teetotal", () => {
  test("core-redline-teetotal", () => {
    { expect(extractMemberRedLines([], ["teetotal"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["no_drinking"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["alcohol_abstinent"]).strictSober).toBe(true); }
    { expect(extractMemberRedLines([], ["sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false); }
  });
});
