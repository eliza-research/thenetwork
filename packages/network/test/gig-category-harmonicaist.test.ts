import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a harmonicaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a harmonicaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 harmonicaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a harmonicaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a harmonicaistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled harmonicaist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 harmonicaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two harmonicaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 harmonicaist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused harmonicaist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two harmonicaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no harmonicaists needed").category).toBeUndefined();
});

test("a harmonicaist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a harmonicaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 harmonicaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a harmonicaist?")).toBe(false);
  expect(isGigCommand("We don't need a harmonicaist in Brooklyn, $50/hr")).toBe(false);
});
