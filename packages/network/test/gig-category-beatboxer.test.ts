import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a beatboxer gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a beatboxer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 beatboxers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a beatboxer lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a beatboxerx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled beatboxer requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 beatboxers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two beatboxers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 beatboxer, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused beatboxer request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two beatboxers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no beatboxers needed").category).toBeUndefined();
});

test("a beatboxer request starts a gig, a question does not", () => {
  expect(isGigCommand("need a beatboxer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 beatboxers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a beatboxer?")).toBe(false);
  expect(isGigCommand("We don't need a beatboxer in Brooklyn, $50/hr")).toBe(false);
});
