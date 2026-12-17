import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sanshinist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sanshinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sanshinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two sanshinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a sanshinist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a sanshinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two sanshinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sanshinist?")).toBe(false);
  expect(isGigCommand("We don't need a sanshinist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused sanshinist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sanshinist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two sanshinists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no sanshinists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sanshin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sanshinistx in Brooklyn, $50/hr").category).toBeUndefined();
});
