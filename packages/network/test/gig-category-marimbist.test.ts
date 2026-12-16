import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a marimbist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a marimbist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 marimbists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a marimbist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a marimbistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled marimbist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 marimbists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two marimbists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 marimbist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused marimbist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two marimbists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no marimbists needed").category).toBeUndefined();
});

test("a marimbist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a marimbist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 marimbists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a marimbist?")).toBe(false);
  expect(isGigCommand("We don't need a marimbist in Brooklyn, $50/hr")).toBe(false);
});
