import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig needed "in a couple of days" states the same two-day deadline as
// "in 2 days" or "within two days", which already read as the 48h
// turnaround; dropping the couple form loses the poster's stated deadline.
test("a gig due in a couple of days reads as 48h", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in a couple of days").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within a couple days").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in the next couple of days").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, a couple of days from now").turnaround).toBe("48h");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 2 days").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr this week").turnaround).toBe("this_week");
  expect(parseGigPosting("post a gig: need a couple of movers in Brooklyn $50/hr").turnaround).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr").turnaround).toBeUndefined();
});

test("couple-of-days pay timing and refused deadlines do not set a deadline", () => {
  expect(parseGigPosting("need a mover, paid in a couple of days, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover, payment within a couple of days").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, not in a couple of days, this weekend").turnaround).toBe("this_week");
});
