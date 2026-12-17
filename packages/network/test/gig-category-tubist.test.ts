import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tubist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tubist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tubists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a tubist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tubistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled tubist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 tubists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tubists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 tubist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused tubist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two tubists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no tubists needed").category).toBeUndefined();
});

test("a tubist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a tubist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tubists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tubist?")).toBe(false);
  expect(isGigCommand("We don't need a tubist in Brooklyn, $50/hr")).toBe(false);
});
