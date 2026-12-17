import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cornetist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a cornetist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cornetists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a cornetist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a cornetistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled cornetist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 cornetists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cornetists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 cornetist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused cornetist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two cornetists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no cornetists needed").category).toBeUndefined();
});

test("a cornetist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a cornetist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cornetists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cornetist?")).toBe(false);
  expect(isGigCommand("We don't need a cornetist in Brooklyn, $50/hr")).toBe(false);
});
