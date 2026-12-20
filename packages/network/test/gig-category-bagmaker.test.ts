import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bagmaker gig reads as creative like a tailor or seamstress gig", () => {
  expect(parseGigPosting("post a gig: need a bagmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bagmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bagmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a seamstress in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bagmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bagmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bagmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bagmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two bagmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bagmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
