import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a vielleist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a vielleist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 vielleists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two vielleists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a vielleist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a vielleist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two vielleists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a vielleist?")).toBe(false);
  expect(isGigCommand("We don't need a vielleist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused vielleist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a vielleist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two vielleists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no vielleists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a vielle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a vielleistx in Brooklyn, $50/hr").category).toBeUndefined();
});
