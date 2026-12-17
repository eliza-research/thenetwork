import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a melodicaist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a melodicaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 melodicaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two melodicaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("melodicaist starts a gig, and a refused melodicaist does not supply category or count", () => {
  expect(isGigCommand("need a melodicaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 melodicaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a melodicaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no melodicaists needed").category).toBeUndefined();
});

test("a melodicaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a melodicaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
