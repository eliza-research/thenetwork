import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("ASAP reads as the same-day turnaround it states", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, ASAP").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, as soon as possible").turnaround).toBe("same_day");
});

test("no rush reads as a flexible turnaround", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, no rush").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, whenever works").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, not ASAP, no rush").turnaround).toBe("flexible");
});

test("existing turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").turnaround).toBeUndefined();
});
