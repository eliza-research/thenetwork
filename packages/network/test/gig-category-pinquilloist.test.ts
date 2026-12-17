import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pinquilloist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a pinquilloist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 pinquilloists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two pinquilloists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("pinquilloist starts a gig, and a refused pinquilloist does not supply category or count", () => {
  expect(isGigCommand("need a pinquilloist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 pinquilloists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a pinquilloist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no pinquilloists needed").category).toBeUndefined();
});

test("a pinquilloist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a pinquilloistx in Brooklyn, $50/hr").category).toBeUndefined();
});
