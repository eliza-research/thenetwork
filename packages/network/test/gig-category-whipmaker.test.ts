import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a whipmaker gig reads as creative", () => {
  expect(parseGigPosting("post a gig: need a whipmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a whip-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a whip maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 whipmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two whip-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need whipmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need whip-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need whip making in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a whipmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three whipmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no whipmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no whipmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not whip-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need whipmakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a whip in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a whipmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a whip-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two whipmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a whipmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
