import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-children-welcome-kids-welcome", () => {
  test("core-redline-children-welcome-kids-welcome", () => {
    expect(extractMemberRedLines([], ["children_welcome"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["kids_welcome"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false);
  });
});
