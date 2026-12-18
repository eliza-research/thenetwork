import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a chingist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a chingist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chingists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two chingists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted chingist requests start a gig and refused ones do not supply category or count", () => {
  expect(isGigCommand("need 2 chingists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two chingists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a chingist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no chingists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three chingists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three chingists").slots).toBeUndefined();
});

test("a bare ching or a chingist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ching in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a chingistx in Brooklyn, $50/hr").category).toBeUndefined();
});
