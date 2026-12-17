import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-vegan-events-vegan-meetups", () => {
  test("core-redline-vegan-events-vegan-meetups", () => {
    expect(extractMemberRedLines([], ["vegan_events"]).vegan).toBe(true); expect(extractMemberRedLines([], ["vegan_meetups"]).vegan).toBe(true);
    expect(extractMemberRedLines([], ["vegan"]).vegan).toBe(true); expect(extractMemberRedLines([], ["not:vegan_events"]).vegan).toBe(false); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false); expect(extractMemberRedLines([], ["vegan_events"]).vegetarian).toBe(false);
  });
});
