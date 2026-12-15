import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stated count of luthiers reads as gig slots, digit or spelled", () => {
  expect(isGigCommand("need 2 luthiers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two luthiers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 luthiers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two luthiers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("gig: 2 luthiers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a luthier offering services reads as a natural gig offer, like a carpenter", () => {
  expect(parseNaturalGigIntent("I'm a luthier offering violin repair")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("I'm a carpenter offering custom shelves")).toMatchObject({ side: "offering" });
});

test("luthier questions and uncounted mentions do not start a gig", () => {
  expect(isGigCommand("Do you need two luthiers?")).toBe(false);
  expect(parseGigPosting("post a gig: $75 luthier in Brooklyn").slots).toBeUndefined();
});
