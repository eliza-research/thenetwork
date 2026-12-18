import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-wheelchair-events-step-free-venues", () => {
  test("core-redline-wheelchair-events-step-free-venues", () => {
    expect(extractMemberRedLines([], ["wheelchair_events"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["step_free_venues"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["not:wheelchair_events"]).wheelchairNeeded).toBe(false); expect(extractMemberRedLines([], ["coffee"]).wheelchairNeeded).toBe(false); expect(extractMemberRedLines([], ["wheelchair_events"]).smokeFree).toBe(false);
    expect(extractMemberRedLines([], ["wheelchair-events"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["step-free-venues"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["not:wheelchair-events"]).wheelchairNeeded).toBe(false);
  });
});
