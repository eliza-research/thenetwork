import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lens maker gig reads as creative", () => {
  expect(parseGigPosting("post a gig: need a lens maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a lens-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a lensmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lens makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two lens-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 lens  makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need lens-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need lens making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need lensmaking in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lens maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lens makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lens makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lens-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lens-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need lens-makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lens in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lens maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a lensmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lens makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lens maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
