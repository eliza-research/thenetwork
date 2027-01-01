import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig needed "within 48 hours" or "in 2 days" states the same deadline as
// "tomorrow" or "48h", which already read as the 48h turnaround; dropping the
// spelled-out forms loses the poster's stated deadline from the draft.
test("a 48-hour or two-day gig turnaround reads as 48h", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 48 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 48 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 2 days").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within two days").turnaround).toBe("48h");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr tomorrow").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, 48h").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr this week").turnaround).toBe("this_week");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 12 days").turnaround).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr").turnaround).toBeUndefined();
});

test("48-hour pay, history and work hours do not set a deadline", () => {
  expect(parseGigPosting("need a mover, paid within 48 hours, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover, payment in 2 days").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, not within two days, this weekend").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover, posted 48 hours ago").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, 48 hours a week").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover within 48 hrs, paid in two days").turnaround).toBe("48h");
});
