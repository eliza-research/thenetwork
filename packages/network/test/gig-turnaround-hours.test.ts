import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig due in hours or in a day reads as 48h", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 12 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 6 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 36 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 1 day").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within a day").turnaround).toBe("48h");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 24 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 72 hours").turnaround).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr today").turnaround).toBe("same_day");
});

test("hourly pay and denied deadlines do not set a deadline", () => {
  expect(parseGigPosting("need a mover, paid within 12 hours, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover, not within 12 hours, this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover, posted 12 hours ago").turnaround).toBeUndefined();
});
