import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a tanner gig is recognised like other trade roles", () => {
  expect(isGigCommand("need a tanner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tanners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tanners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tanners in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two tanners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a tanner in Brooklyn, $50/hr").category).toBe("creative");
});

test("a tanner offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a tanner offering leather work")).toMatchObject({
    side: "offering", category: "creative",
  });
});

test("a refused tanner does not take over the gig and questions stay questions", () => {
  expect(parseGigPosting("post a gig: need a painter, not a tanner, in Brooklyn, $50/hr").category)
    .toBe("labor_moving");
  expect(isGigCommand("Do you need two tanners?")).toBe(false);
});
