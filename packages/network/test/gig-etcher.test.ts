import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an etcher gig starts intake like a painter gig", () => {
  expect(isGigCommand("need an etcher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 etchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two etchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need an etcher in Brooklyn?")).toBe(false);
});

test("counted etcher roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 etchers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two etchers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need an etcher in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience etchers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no etchers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for etchers").category).toBe("event_staff");
});

test("an etcher offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm an etcher offering etchings in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm an etcher offering etchings in Brooklyn").desireId).toBe("offer_local_service");
});
