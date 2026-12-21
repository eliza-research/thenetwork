import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lampworker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a lampworker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lampworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two lampworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need lampworking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need lampwork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need lamp-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need lamp work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lampworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lampworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lampworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lampworking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lampwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lampworking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a lampworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lampworkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lampworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lamp in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lampworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lampworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lampworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
