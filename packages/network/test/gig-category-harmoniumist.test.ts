import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a harmoniumist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a harmoniumist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a harmonium player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted harmoniumists supply the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 harmoniumists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two harmoniumists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 harmonium players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a harmoniumist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a harmoniumist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 harmoniumists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a harmonium player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a harmoniumist?")).toBe(false);
});

test("a refused harmoniumist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a harmoniumist, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two harmoniumists, need three tutors, $50/hr")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no harmoniumists needed, $50/hr").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a harmonium in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a harmoniumistx in Brooklyn, $50/hr").category).toBeUndefined();
});
