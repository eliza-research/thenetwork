import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shamisenist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a shamisenist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 shamisenists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two shamisenists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("shamisenist start, counted, and refused forms", () => {
  expect(isGigCommand("need a shamisenist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 shamisenists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shamisenist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a shamisenist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no shamisenists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two shamisenists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a shamisenist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a shamisenistx in Brooklyn, $50/hr").category).toBeUndefined();
});
