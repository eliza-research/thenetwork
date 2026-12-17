import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an archlutenist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need an archlutenist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 archlutenists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two archlutenists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("archlutenist starts a gig, and a refused archlutenist does not supply category or count", () => {
  expect(isGigCommand("need an archlutenist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 archlutenists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an archlutenist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no archlutenists needed").category).toBeUndefined();
});

test("an archlutenist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an archlutenistx in Brooklyn, $50/hr").category).toBeUndefined();
});
