import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stitcher gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a stitcher in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stitchers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 stitchers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two stitchers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need stitching in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stitcher")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stitchers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stitchers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stitching needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not stitching")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a stitcherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stitchingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stitch in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stitches in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a stitcher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stitchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stitcher?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
