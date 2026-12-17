import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a celestaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a celestaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 celestaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two celestaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a celestaist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a celestaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two celestaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a celestaist?")).toBe(false);
  expect(isGigCommand("We don't need a celestaist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused celestaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a celestaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two celestaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no celestaists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a celesta in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a celestaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
