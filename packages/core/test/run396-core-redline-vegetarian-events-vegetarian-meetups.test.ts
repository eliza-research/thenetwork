import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegetarian-events-vegetarian-meetups", () => {
  test("core-redline-vegetarian-events-vegetarian-meetups", () => {
    expect(extractMemberRedLines([], ["vegetarian_events"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["vegetarian_meetups"]).vegetarian).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["not:vegetarian_events"]).vegetarian).toBe(false); expect(extractMemberRedLines([], ["coffee"]).vegetarian).toBe(false); expect(extractMemberRedLines([], ["vegetarian_events"]).vegan).toBe(false);
  });
});
