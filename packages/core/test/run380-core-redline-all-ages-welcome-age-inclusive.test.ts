import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-all-ages-welcome-age-inclusive", () => {
  test("core-redline-all-ages-welcome-age-inclusive", () => {
    expect(extractMemberRedLines([], ["all_ages_welcome"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["age_inclusive"]).allAgesOnly).toBe(true);
    expect(extractMemberRedLines([], ["all_ages"]).allAgesOnly).toBe(true); expect(extractMemberRedLines([], ["coffee"]).allAgesOnly).toBe(false);
  });
});
