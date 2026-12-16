import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a trumpeter gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a trumpeter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 trumpeters in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: trumpeter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted trumpeters supply the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 trumpeters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two trumpeters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a trumpeter request starts a gig, a question does not", () => {
  expect(isGigCommand("need a trumpeter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 trumpeters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a trumpeter?")).toBe(false);
});

test("a refused trumpeter does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a trumpeter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no trumpeters needed").category).toBeUndefined();
});

test("a trumpeter lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a trumpeterx in Brooklyn, $50/hr").category).toBeUndefined();
});
