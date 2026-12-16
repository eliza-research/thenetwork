import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a cheesemaker gig is recognised like other food-service gig roles", () => {
  expect(isGigCommand("need a cheesemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cheesemakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a cheesemaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cheesemakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "event_staff",
  });
  expect(parseGigPosting("post a gig: need two cheesemakers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a cheesemaker offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a cheesemaker offering fresh cheese")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
});

test("a refused cheesemaker does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 bartenders, not 3 cheesemakers")).toMatchObject({
    slots: 2,
    category: "event_staff",
  });
  expect(parseGigPosting("post a gig: no cheesemakers needed").category).toBeUndefined();
});

test("a cheesemaker lookalike or a question is not a cheesemaker gig", () => {
  expect(isGigCommand("need a cheesemakerx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("Do you need a cheesemaker?")).toBe(false);
  expect(parseGigPosting("post a gig: need a cheesemakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
