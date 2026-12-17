import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-limited-distance-short-distance", () => {
  test("core-redline-limited-distance-short-distance", () => {
    expect(extractMemberRedLines([], ["limited_distance"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["short_distance_only"]).lowWalking).toBe(true);
    expect(extractMemberRedLines([], ["low_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowWalking).toBe(false);
  });
});
