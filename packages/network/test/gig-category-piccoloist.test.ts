import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a piccoloist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a piccoloist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 piccoloists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two piccoloists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("piccoloist starts a gig, and a refused piccoloist does not supply category or count", () => {
  expect(isGigCommand("need a piccoloist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 piccoloists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a piccoloist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no piccoloists needed").category).toBeUndefined();
});

test("a piccoloist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a piccoloistx in Brooklyn, $50/hr").category).toBeUndefined();
});
