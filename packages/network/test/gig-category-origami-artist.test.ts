import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an origami artist gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need an origami artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an origami maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 origami artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two origami makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need origami art in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need origami folding in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an origami artist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three origami artists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no origami artists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an origami artistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need origami artx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two origami artists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an origami artist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
