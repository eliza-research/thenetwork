import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a panduraist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a panduraist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 panduraists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two panduraists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("panduraist starts a gig, and a refused panduraist does not supply category or count", () => {
  expect(isGigCommand("need a panduraist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 panduraists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a panduraist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no panduraists needed").category).toBeUndefined();
});

test("a panduraist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a panduraistx in Brooklyn, $50/hr").category).toBeUndefined();
});
