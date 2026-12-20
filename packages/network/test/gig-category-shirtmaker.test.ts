import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shirtmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a shirtmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 shirtmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two shirtmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a shirt maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two shirt makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a shirt-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need shirt-makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shirtmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three shirtmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no shirtmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shirtmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shirt in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two shirtmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shirtmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a seamstress in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
