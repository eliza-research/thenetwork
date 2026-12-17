import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-halal-events-halal-meetups", () => {
  test("core-redline-halal-events-halal-meetups", () => {
    expect(extractMemberRedLines([], ["halal_events"]).halal).toBe(true); expect(extractMemberRedLines([], ["halal_meetups"]).halal).toBe(true);
    expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["not:halal_events"]).halal).toBe(false); expect(extractMemberRedLines([], ["coffee"]).halal).toBe(false); expect(extractMemberRedLines([], ["halal_events"]).kosher).toBe(false);
  });
});
