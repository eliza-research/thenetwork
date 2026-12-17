import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a biwaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a biwaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 biwaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two biwaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a biwaist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a biwaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two biwaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a biwaist?")).toBe(false);
  expect(isGigCommand("We don't need a biwaist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused biwaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a biwaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two biwaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no biwaists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a biwa in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a biwaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
