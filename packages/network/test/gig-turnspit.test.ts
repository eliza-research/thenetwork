import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a turnspit gig reads as event_staff like a caterer or waiter gig", () => {
  expect(parseGigPosting("post a gig: need a turnspit in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 turnspits in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("turnspit counts read as slots and start a gig like other counted roles", () => {
  expect(isGigCommand("need a turnspit in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 turnspits in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two turnspits in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two turnspits?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 turnspits in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two turnspits in Brooklyn, $50/hr").slots).toBe(2);
});

test("a turnspit offering routes to offer_local_service like a painter offering", () => {
  const phrase = "I'm a turnspit booking";
  expect(parseNaturalGigIntent(phrase)).toMatchObject({ side: "offering", category: "event_staff" });
  const c = classify(phrase);
  expect(c.kind).toBe("people_request");
  expect(c.desireId).toBe("offer_local_service");
});
