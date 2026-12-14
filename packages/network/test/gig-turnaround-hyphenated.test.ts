import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A hyphenated "48-hour turnaround" (or "two-day turnaround") states the
// same deadline as "within 48 hours" / "in 2 days", which already read as
// the 48h turnaround; dropping the adjective form loses the poster's
// stated deadline from the draft.
test("a hyphenated hour or day turnaround reads as 48h", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, 48-hour turnaround").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, 24-hour turnaround").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, two-day turnaround").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, 2-day turnaround").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, two day deadline").turnaround).toBe("48h");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 48 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr tomorrow").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr this week").turnaround).toBe("this_week");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr").turnaround).toBeUndefined();
});

test("a hyphenated duration that is not a deadline does not set one", () => {
  expect(parseGigPosting("need a mover, 48-hour work week").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, 24-hour shift").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, two-day job").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, 72-hour turnaround").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, no 48-hour turnaround, this week").turnaround).toBe("this_week");
});
