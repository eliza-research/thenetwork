import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a comedian gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a comedian in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 comedians in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 comedians, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two comedians in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a comedian")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for comedians").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no comedians needed").category).toBeUndefined();
  expect(isGigCommand("Do you need two comedians?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need comedy in Brooklyn, $50/hr").category).toBeUndefined();
});
