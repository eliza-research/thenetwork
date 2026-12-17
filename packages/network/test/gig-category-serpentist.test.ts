import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a serpentist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a serpentist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 serpentists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two serpentists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("serpentist starts a gig, and a refused serpentist does not supply category or count", () => {
  expect(isGigCommand("need a serpentist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 serpentists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a serpentist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no serpentists needed").category).toBeUndefined();
});

test("a serpentist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a serpentistx in Brooklyn, $50/hr").category).toBeUndefined();
});
