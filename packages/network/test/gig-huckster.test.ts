import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a huckster gig starts intake like a server gig", () => {
  expect(isGigCommand("need a huckster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 hucksters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hucksters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a huckster in Brooklyn?")).toBe(false);
});

test("counted huckster roles read as slots with the event_staff category", () => {
  expect(parseGigPosting("post a gig: need 2 hucksters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("post a gig: need two hucksters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("need a huckster in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff" });
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("refused or audience hucksters do not supply the category", () => {
  expect(parseGigPosting("post a gig: no hucksters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for hucksters").category).toBe("tutoring");
});

test("a huckster offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a huckster offering street vending in Brooklyn")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
  expect(classify("I'm a huckster offering street vending in Brooklyn").desireId).toBe("offer_local_service");
});
