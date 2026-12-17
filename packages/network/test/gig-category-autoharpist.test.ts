import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an autoharpist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need an autoharpist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 autoharpists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two autoharpists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("autoharpist starts a gig, and a refused autoharpist does not supply category or count", () => {
  expect(isGigCommand("need an autoharpist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 autoharpists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an autoharpist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no autoharpists needed").category).toBeUndefined();
});

test("an autoharpist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an autoharpistx in Brooklyn, $50/hr").category).toBeUndefined();
});
