import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-low-walking-events-low-walking-meetups", () => {
  test("core-redline-low-walking-events-low-walking-meetups", () => {
    expect(extractMemberRedLines([], ["low_walking_events"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["low_walking_meetups"]).lowWalking).toBe(true);
    expect(extractMemberRedLines([], ["low_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["not:low_walking_events"]).lowWalking).toBe(false); expect(extractMemberRedLines([], ["coffee"]).lowWalking).toBe(false); expect(extractMemberRedLines([], ["low_walking_events"]).smokeFree).toBe(false);
  });
});
