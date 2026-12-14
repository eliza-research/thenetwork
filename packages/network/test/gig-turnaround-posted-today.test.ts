import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an apply or posted day is not the gig turnaround", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday, apply today").turnaround).toBe("this_week");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, posted today, event next month").turnaround).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday, apply tomorrow").turnaround).toBe("this_week");
});

test("an apply-by or deadline day is not the gig turnaround", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday, apply by today").turnaround).toBe("this_week");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, posted on today, event next month").turnaround).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, deadline today, event Saturday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, applications close today, event Saturday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, interview tomorrow, event Saturday").turnaround).toBe("this_week");
});

test("a stated same-day gig is unchanged", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, tomorrow").turnaround).toBe("48h");
});

test("an RSVP or reply-by day is not the gig turnaround", () => {
  for (const phrase of ["event Saturday, RSVP by today", "event Saturday, reply by tomorrow", "event Saturday, respond by today", "event Saturday, RSVP today"])
    expect(parseGigPosting(`need a bartender in Brooklyn, $50/hr, ${phrase}`).turnaround).toBe("this_week");
});
