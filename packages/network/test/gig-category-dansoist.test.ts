import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dansoist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a dansoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 dansoists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 dansoist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two dansoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a dansoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dansoists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dansoists needed").category).toBeUndefined();
  expect(isGigCommand("need two dansoists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two dansoists?")).toBe(false);
  expect(isGigCommand("We don't need a dansoist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare danso or a dansoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a danso in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dansoistx in Brooklyn, $50/hr").category).toBeUndefined();
});
