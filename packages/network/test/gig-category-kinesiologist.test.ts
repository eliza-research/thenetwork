import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kinesiologist gig reads as tutoring like a trainer gig", () => {
  expect(parseGigPosting("post a gig: need a kinesiologist in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 kinesiologists in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a trainer in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 kinesiologists, $50/hr, Brooklyn")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need two kinesiologists in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 florists, not a kinesiologist")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist for kinesiologists").category).toBe("creative");
  expect(parseGigPosting("post a gig: no kinesiologists needed").category).toBeUndefined();
  expect(isGigCommand("Do you need two kinesiologists?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need kinesiology in Brooklyn, $50/hr").category).toBeUndefined();
});
