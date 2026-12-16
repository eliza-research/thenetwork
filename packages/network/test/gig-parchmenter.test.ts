import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a parchmenter gig starts intake like a painter gig", () => {
  expect(isGigCommand("need a parchmenter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 parchmenters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two parchmenters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a parchmenter in Brooklyn?")).toBe(false);
});

test("counted parchmenter roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 parchmenters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two parchmenters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a parchmenter in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience parchmenters do not supply the category", () => {
  expect(parseGigPosting("post a gig: no parchmenters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for parchmenters").category).toBe("event_staff");
});

test("a parchmenter offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a parchmenter offering parchment in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a parchmenter offering parchment in Brooklyn").desireId).toBe("offer_local_service");
});
