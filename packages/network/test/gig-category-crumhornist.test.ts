import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a crumhornist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a crumhornist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 crumhornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two crumhornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("crumhornist starts a gig, and a refused crumhornist does not supply category or count", () => {
  expect(isGigCommand("need a crumhornist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 crumhornists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a crumhornist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no crumhornists needed").category).toBeUndefined();
});

test("a crumhornist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a crumhornistx in Brooklyn, $50/hr").category).toBeUndefined();
});
