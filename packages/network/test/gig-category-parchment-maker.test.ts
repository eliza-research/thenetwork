import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a parchment maker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a parchment maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a parchmentmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 parchment makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two parchmentmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need parchment making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need parchmentmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a parchment-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 parchment-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need parchment-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a parchment maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three parchment makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no parchment makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a parchment makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need parchment makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need parchment in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two parchment makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a parchment maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
