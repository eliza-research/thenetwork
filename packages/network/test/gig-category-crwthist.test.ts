import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a crwthist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a crwthist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 crwthists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two crwthists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a crwthist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a crwthist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two crwthists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a crwthist?")).toBe(false);
  expect(isGigCommand("We don't need a crwthist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused crwthist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a crwthist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two crwthists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no crwthists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a crwth in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a crwthistx in Brooklyn, $50/hr").category).toBeUndefined();
});
