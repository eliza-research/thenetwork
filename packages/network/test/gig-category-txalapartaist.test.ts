import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a txalapartaist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a txalapartaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 txalapartaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two txalapartaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("txalapartaist starts a gig, and a refused txalapartaist does not supply category or count", () => {
  expect(isGigCommand("need a txalapartaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 txalapartaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a txalapartaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no txalapartaists needed").category).toBeUndefined();
});

test("a txalapartaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a txalapartaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
