import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an arranger gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an arranger in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 arrangers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("an arranger lookalike or the verb arrange does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an arrangerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need to arrange flowers in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled arranger requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 arrangers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two arrangers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 arranger, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused arranger request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two arrangers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no arrangers needed").category).toBeUndefined();
});

test("an arranger request starts a gig, a question does not", () => {
  expect(isGigCommand("need an arranger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 arrangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an arranger?")).toBe(false);
  expect(isGigCommand("We don't need an arranger in Brooklyn, $50/hr")).toBe(false);
});
