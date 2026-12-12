import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig needed "within 24 hours" or "next day" states the same urgency as
// "tomorrow", which already reads as the 48h turnaround; dropping it loses
// the poster's stated deadline from the draft.
test("a 24-hour or next-day gig turnaround reads as 48h", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, within 24 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, in 24 hours").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, next day").turnaround).toBe("48h");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within 24h").turnaround).toBe("48h");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, next-day turnaround").turnaround).toBe("48h");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr tomorrow").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, this weekend").turnaround).toBe("this_week");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr").turnaround).toBeUndefined();
});

test("a payment promise or a denied deadline does not change when the work is due", () => {
  expect(parseGigPosting("need a mover, $50/hr, paid within 24 hours, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover this weekend, paid $50/hr within 24h").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover this weekend, $50/hr, next day payment").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover, $50/hr, payment due next day").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, $50/hr, not within 24 hours, this week").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover next day, $50/hr, paid within 24 hours").turnaround).toBe("48h");
});
