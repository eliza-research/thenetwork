import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig needed "by end of week" or "before the weekend" states the same
// deadline as "this week", which already reads as the this_week turnaround;
// dropping the end-of-week forms loses the poster's stated deadline.
test("an end-of-week gig turnaround reads as this_week", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by end of week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by the end of this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, before the end of the week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, before the weekend").turnaround).toBe("this_week");
});

test("a later or refused end-of-week mention does not set this_week", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, end of next week").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by end of the month").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not by end of week, flexible").turnaround).toBe("flexible");
});

test("end-of-week pay does not set a deadline, existing turnarounds unchanged", () => {
  expect(parseGigPosting("need a mover in Brooklyn, paid by end of week, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover in Brooklyn, paid at the end of the week").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr").turnaround).toBeUndefined();
});
