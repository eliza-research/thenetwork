import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a maltster gig starts intake like a bartender gig", () => {
  expect(isGigCommand("need a maltster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 maltsters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two maltsters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a maltster?")).toBe(false);
});

test("counted maltster roles read as slots with the event_staff category", () => {
  expect(parseGigPosting("post a gig: need 2 maltsters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two maltsters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a maltster in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff" });
  expect(parseGigPosting("need 2 maltsters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("a maltster offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a maltster offering custom malt for brewers")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
  expect(classify("I'm a maltster offering custom malt for brewers").desireId).toBe("offer_local_service");
});
