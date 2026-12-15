import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a cordwainer gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a cordwainer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 cordwainers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two cordwainers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("cordwainer intake mirrors handyman, questions stay out", () => {
  expect(isGigCommand("need a cordwainer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cordwainers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two cordwainers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a cordwainer?")).toBe(false);
  expect(isGigCommand("need two cordwainers in Brooklyn?")).toBe(false);
});

test("a cordwainer offering repairs reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a cordwainer offering repairs in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("I'm a painter offering repairs in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
});
