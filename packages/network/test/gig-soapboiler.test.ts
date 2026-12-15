import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a soapboiler gig starts intake like a tailor gig", () => {
  expect(isGigCommand("need a soapboiler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 soapboilers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two soapboilers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a soapboiler in Brooklyn?")).toBe(false);
});

test("counted soapboiler roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 soapboilers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two soapboilers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need a soapboiler in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
});

test("refused or audience soapboilers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no soapboilers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for soapboilers").category).toBe("event_staff");
});

test("a soapboiler offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a soapboiler offering handmade soap in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a soapboiler offering handmade soap in Brooklyn").desireId).toBe("offer_local_service");
});
