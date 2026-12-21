import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a macrame artist gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a macrame artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a macrame maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 macrame artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two macrame makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need macrame art in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a macramé artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a macrame-artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need macramé art in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need macrame-art in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a macrame artist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three macrame artists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no macrame artists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no macrame art needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no macramé art needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, no macrame art needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a macrame artistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need macrame artx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two macrame artists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a macrame artist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
