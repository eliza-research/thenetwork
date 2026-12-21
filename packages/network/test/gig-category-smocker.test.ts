import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a smocker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a smocker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 smockers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two smockers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need smocking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a smocker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three smockers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no smockers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no smocking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dont need smocking").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no need for smocking").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a smockerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need smockingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a smock in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two smockers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a smocker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
