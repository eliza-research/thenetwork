import { describe, expect, test } from "vitest";
import { gigSlotAnswer, parseGigPosting } from "../src/gigs.ts";

describe("gig slots stated as a quartet", () => {
  test("a quartet of movers reads four slots", () => {
    expect(gigSlotAnswer("a quartet")).toBe(4);
    const draft = parseGigPosting("need a quartet of movers, $50/hr");
    expect(draft.slots).toBe(4);
    expect(draft.title).toBe("movers");
  });
  test("a quartet of hours reads no slots", () => {
    expect(parseGigPosting("need movers for a quartet of hours, $50/hr").slots).toBeUndefined();
  });
});
