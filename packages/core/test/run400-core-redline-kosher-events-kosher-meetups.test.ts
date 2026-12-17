import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-kosher-events-kosher-meetups", () => {
  test("core-redline-kosher-events-kosher-meetups", () => {
    expect(extractMemberRedLines([], ["kosher_events"]).kosher).toBe(true); expect(extractMemberRedLines([], ["kosher_meetups"]).kosher).toBe(true);
    expect(extractMemberRedLines([], ["kosher"]).kosher).toBe(true); expect(extractMemberRedLines([], ["not:kosher_events"]).kosher).toBe(false); expect(extractMemberRedLines([], ["coffee"]).kosher).toBe(false); expect(extractMemberRedLines([], ["kosher_events"]).halal).toBe(false);
  });
});
