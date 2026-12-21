import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gemsetter gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a gemsetter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gemsetters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two gemsetters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a gem-setter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need gem setting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gemsetter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three gemsetters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no gemsetters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gemsetterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gem in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two gemsetters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a gemsetter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
