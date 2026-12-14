import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a ticket taker gig reads as event_staff like a bartender or coat check gig", () => {
  expect(parseGigPosting("post a gig: need a ticket taker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 ticket takers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a ticket-taker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 ticket-takers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare ticket, a take-tickets verb phrase, or a ticket taker lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a ticket in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need someone to take tickets in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ticket takerx in Brooklyn, $50/hr").category).toBeUndefined();
});
