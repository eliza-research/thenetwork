import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shakuhachiist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a shakuhachiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a shakuhachi player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 shakuhachiists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two shakuhachi players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a shakuhachiist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a shakuhachiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a shakuhachi player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two shakuhachiists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shakuhachiist?")).toBe(false);
  expect(isGigCommand("We don't need a shakuhachiist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused shakuhachiist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shakuhachiist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two shakuhachi players, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no shakuhachiists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a shakuhachi in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shakuhachiistx in Brooklyn, $50/hr").category).toBeUndefined();
});
