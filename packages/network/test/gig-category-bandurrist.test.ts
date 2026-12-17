import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bandurrist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a bandurrist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bandurrists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bandurrists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("bandurrist starts a gig, and a refused bandurrist does not supply category or count", () => {
  expect(isGigCommand("need a bandurrist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bandurrists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bandurrist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bandurrists needed").category).toBeUndefined();
});

test("a bandurrist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bandurristx in Brooklyn, $50/hr").category).toBeUndefined();
});
