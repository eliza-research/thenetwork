import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kotoist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kotoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kotoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two kotoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a kotoist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a kotoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two kotoists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a kotoist?")).toBe(false);
  expect(isGigCommand("We don't need a kotoist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused kotoist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a kotoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two kotoists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no kotoists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a koto in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kotoistx in Brooklyn, $50/hr").category).toBeUndefined();
});
