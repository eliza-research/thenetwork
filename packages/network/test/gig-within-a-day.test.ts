import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig within a day turnaround", () => {
  it("reads within a day like within 24 hours", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within a day").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within one day").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 1 day").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within 24 hours").turnaround).toBe("48h");
  });

  it("does not read a payment deadline or a week as the turnaround", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, pay within a day").turnaround).toBeUndefined();
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within a week").turnaround).toBeUndefined();
  });
});
