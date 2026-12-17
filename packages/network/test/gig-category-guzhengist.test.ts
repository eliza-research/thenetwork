import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a guzhengist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a guzhengist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 guzhengists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two guzhengists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("guzhengist start, counted, and refused forms", () => {
  expect(isGigCommand("need a guzhengist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 guzhengists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a guzhengist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a guzhengist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no guzhengists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two guzhengists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a guzhengist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a guzhengistx in Brooklyn, $50/hr").category).toBeUndefined();
});
