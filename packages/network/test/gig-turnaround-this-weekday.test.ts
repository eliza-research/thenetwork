import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// "this Saturday" already reads as the this_week turnaround, but a named
// weekday in the same week ("this Friday") stated no turnaround at all,
// dropping the poster's deadline from the draft.
test("a gig due this Monday-Friday reads as this_week", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this Friday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by this Monday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, on this Wednesday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this coming Thursday").turnaround).toBe("this_week");
});

test("a refused this-weekday does not become the turnaround", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not this Friday, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not this Friday or this Monday, flexible").turnaround).toBe("flexible");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this Saturday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, next Friday").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr").turnaround).toBeUndefined();
});
