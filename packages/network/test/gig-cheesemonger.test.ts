import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a cheesemonger gig is recognised like other food-service gig roles", () => {
  expect(isGigCommand("need a cheesemonger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cheesemongers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a cheesemonger in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cheesemongers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "event_staff",
  });
  expect(parseGigPosting("post a gig: need two cheesemongers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a cheesemonger offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a cheesemonger offering cheese boards")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
});

test("a cheesemonger lookalike or a question is not a cheesemonger gig", () => {
  expect(isGigCommand("need a cheesemongerx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("Do you need a cheesemonger?")).toBe(false);
  expect(parseGigPosting("post a gig: need a cheesemongerx in Brooklyn, $50/hr").category).toBeUndefined();
});
