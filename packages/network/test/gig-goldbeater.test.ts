import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a goldbeater gig starts intake like a painter gig", () => {
  expect(isGigCommand("need a goldbeater in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 goldbeaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two goldbeaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a goldbeater in Brooklyn?")).toBe(false);
});

test("counted goldbeater roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 goldbeaters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two goldbeaters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a goldbeater in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience goldbeaters do not supply the category", () => {
  expect(parseGigPosting("post a gig: no goldbeaters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for goldbeaters").category).toBe("event_staff");
});

test("a goldbeater offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a goldbeater offering gold leaf in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a goldbeater offering gold leaf in Brooklyn").desireId).toBe("offer_local_service");
});
