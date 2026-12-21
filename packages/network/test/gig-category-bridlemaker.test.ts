import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bridlemaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a bridlemaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bridlemakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bridlemakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need bridle making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bridlemaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bridlemaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bridlemakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bridlemakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bridlemakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bridle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two bridlemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bridlemaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a seamstress in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
