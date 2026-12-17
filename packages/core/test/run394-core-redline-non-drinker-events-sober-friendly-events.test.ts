import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-non-drinker-events-sober-friendly-events", () => {
  test("core-redline-non-drinker-events-sober-friendly-events", () => {
    expect(extractMemberRedLines([], ["non_drinker_events"]).nonDrinker).toBe(true); expect(extractMemberRedLines([], ["sober_friendly_events"]).nonDrinker).toBe(true);
    expect(extractMemberRedLines([], ["non_drinker"]).nonDrinker).toBe(true); expect(extractMemberRedLines([], ["not:non_drinker_events"]).nonDrinker).toBe(false); expect(extractMemberRedLines([], ["coffee"]).nonDrinker).toBe(false); expect(extractMemberRedLines([], ["non_drinker_events"]).strictSober).toBe(false);
  });
});
