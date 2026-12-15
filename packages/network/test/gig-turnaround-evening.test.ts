import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// "This evening" and "by end of day" state the same urgency as "tonight" /
// "today", which already read as the same_day turnaround; dropping them
// loses the poster's stated deadline from the draft.
test("a this-evening or by-end-of-day gig turnaround reads as same_day", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, this evening").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by end of day").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by the end of the day").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by EOD").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, by close of business").turnaround).toBe("same_day");
});

test("a refused or payment-only evening deadline is not the turnaround", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not this evening, tomorrow").turnaround).toBe("48h");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, not by end of day, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, paid by end of day, flexible").turnaround).toBe("flexible");
});

test("existing gig turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr tomorrow").turnaround).toBe("48h");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr").turnaround).toBeUndefined();
});
