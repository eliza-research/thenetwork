import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a panderoist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a panderoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 panderoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two panderoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("panderoist starts a gig, and a refused panderoist does not supply category or count", () => {
  expect(isGigCommand("need a panderoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 panderoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a panderoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no panderoists needed").category).toBeUndefined();
});

test("a panderoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a panderoistx in Brooklyn, $50/hr").category).toBeUndefined();
});
