import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a beader gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a beader in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 beaders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two beaders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need beading in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need beadwork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bead-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bead work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a beader")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three beaders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no beaders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no beading needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no beadwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not beading")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a beaderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need beadingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need beadworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bead in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a beader in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two beaders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a beader?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
