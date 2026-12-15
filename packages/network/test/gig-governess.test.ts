import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a governess gig starts intake like a tutor gig", () => {
  expect(isGigCommand("need a governess in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 governesses in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two governesses in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a governess in Brooklyn?")).toBe(false);
});

test("counted governess roles read as slots with the tutoring category", () => {
  expect(parseGigPosting("post a gig: need 2 governesses in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(parseGigPosting("post a gig: need two governesses in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(parseGigPosting("need a governess in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("refused or audience governesses do not supply the category", () => {
  expect(parseGigPosting("post a gig: no governesses needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for governesses").category).toBe("event_staff");
});

test("a governess offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a governess offering childcare lessons in Brooklyn")).toMatchObject({
    side: "offering",
    category: "tutoring",
  });
  expect(classify("I'm a governess offering childcare lessons in Brooklyn").desireId).toBe("offer_local_service");
});
