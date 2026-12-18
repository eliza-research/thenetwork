import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig turnaround refused after the day", () => {
  it("does not read a day the poster ruled out as the turnaround", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today is not possible, flexible").turnaround).toBe("flexible");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today won't work, tomorrow").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, tomorrow is not possible, this week").turnaround).toBe("this_week");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, Saturday doesn't work, flexible").turnaround).toBe("flexible");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, same day is impossible, this week").turnaround).toBe("this_week");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, flexible is not an option, today").turnaround).toBe("same_day");
  });

  it("does not read any day of a coordinated refusal as the turnaround", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today or tomorrow is not possible, flexible").turnaround).toBe("flexible");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today and tomorrow won't work, this week").turnaround).toBe("this_week");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today or tomorrow won't work, flexible").turnaround).toBe("flexible");
  });

  it("keeps stated turnarounds as they were", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, tomorrow").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this week").turnaround).toBe("this_week");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, flexible").turnaround).toBe("flexible");
  });
});
