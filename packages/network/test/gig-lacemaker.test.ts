import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a lacemaker gig starts intake like a tailor/stylist gig", () => {
  expect(isGigCommand("need a lacemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lacemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lacemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a lacemaker?")).toBe(false);
});

test("counted lacemaker roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 lacemakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two lacemakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a lacemaker in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 lacemakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a lacemaker offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a lacemaker offering custom lace veils")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a lacemaker offering custom lace veils").desireId).toBe("offer_local_service");
});
