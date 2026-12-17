import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ocarinist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need an ocarinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ocarinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ocarinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("ocarinist starts a gig, and a refused ocarinist does not supply category or count", () => {
  expect(isGigCommand("need an ocarinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ocarinists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an ocarinist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no ocarinists needed").category).toBeUndefined();
});

test("an ocarinist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an ocarinistx in Brooklyn, $50/hr").category).toBeUndefined();
});
