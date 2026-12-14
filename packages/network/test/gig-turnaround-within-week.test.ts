import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig needed "in 3 days" or "within a week" states a deadline inside the
// same span "this week" and "Saturday" already read as the this_week
// turnaround; dropping the counted forms loses the poster's stated deadline.
test("a gig due in 3-7 days or within a week reads as this_week", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 3 days").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within five days").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within a week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 1 week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within the week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 7 days").turnaround).toBe("this_week");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 2 days").turnaround).toBe("48h");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 12 days").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr").turnaround).toBeUndefined();
});

test("pay timing and refused deadlines do not set the turnaround", () => {
  expect(parseGigPosting("need a mover, paid within a week, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover, payment in 3 days").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, not within a week, flexible").turnaround).toBe("flexible");
});
