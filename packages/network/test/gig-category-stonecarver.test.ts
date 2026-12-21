import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stonecarver gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a stonecarver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stone carver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stone-carver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 stonecarvers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two stonecarvers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need stone carving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stonecarving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stone-carving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stonecarver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stonecarvers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stonecarvers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stonecarving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stone carving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not stone-carving").category).toBeUndefined();
  expect(parseGigPosting("post a gig: don't need stonecarving").category).toBeUndefined();
  expect(parseGigPosting("post a gig: stonecarving not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stonecarving, need tutoring, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need tutoring, no stone carving, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stonecarverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stonecarvingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stone in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a carver in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two stonecarvers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stonecarver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
