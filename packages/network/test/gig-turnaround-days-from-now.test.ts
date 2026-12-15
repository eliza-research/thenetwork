import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig needed "two days from now" states the same two-day deadline as
// "in 2 days" or "within two days", which already read as the 48h
// turnaround; dropping the from-now form loses the poster's stated deadline.
test("a gig due two days from now reads as 48h", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, two days from now").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, 2 days from now").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr due two days from now").turnaround).toBe("48h");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 2 days").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr tomorrow").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr this week").turnaround).toBe("this_week");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr").turnaround).toBeUndefined();
});

test("a longer, refused or pay-timing from-now span does not set a deadline", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, three days from now").turnaround).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, 3 days from now").turnaround).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, not two days from now, this week").turnaround).toBe("this_week");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, payment two days from now").turnaround).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, two days from now payment").turnaround).toBeUndefined();
});
