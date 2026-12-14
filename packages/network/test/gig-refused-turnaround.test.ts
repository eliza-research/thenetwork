import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("refused gig turnaround", () => {
  it("does not read a refused day as the turnaround", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not today, this week").turnaround).toBe("this_week");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not today but tomorrow").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not this week, flexible").turnaround).toBe("flexible");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not Saturday, flexible").turnaround).toBe("flexible");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not flexible").turnaround).toBeUndefined();
  });

  it("keeps stated turnarounds as they were", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, tomorrow").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this week").turnaround).toBe("this_week");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, flexible").turnaround).toBe("flexible");
  });
});
