import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a needlemaker gig starts intake like a painter gig", () => {
  expect(isGigCommand("need a needlemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 needlemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two needlemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a needlemaker in Brooklyn?")).toBe(false);
});

test("counted needlemaker roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 needlemakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two needlemakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a needlemaker in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience needlemakers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no needlemakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for needlemakers").category).toBe("event_staff");
});

test("a needlemaker offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a needlemaker offering needles in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a needlemaker offering needles in Brooklyn").desireId).toBe("offer_local_service");
});
