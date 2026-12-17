import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kanteleist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kanteleist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kanteleists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two kanteleists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("kanteleist start, counted, and refused forms", () => {
  expect(isGigCommand("need a kanteleist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 kanteleists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a kanteleist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a kanteleist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no kanteleists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two kanteleists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a kanteleist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kanteleistx in Brooklyn, $50/hr").category).toBeUndefined();
});
