import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ophicleidist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an ophicleidist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an ophicleide player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted ophicleidists supply the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 ophicleidists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ophicleidists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 ophicleide players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("an ophicleidist request starts a gig, a question does not", () => {
  expect(isGigCommand("need an ophicleidist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ophicleidists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an ophicleide player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an ophicleidist?")).toBe(false);
});

test("a refused ophicleidist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an ophicleidist, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two ophicleidists, need three tutors, $50/hr")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no ophicleidists needed, $50/hr").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an ophicleide in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ophicleidistx in Brooklyn, $50/hr").category).toBeUndefined();
});
