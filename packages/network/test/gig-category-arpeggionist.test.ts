import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an arpeggionist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need an arpeggionist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 arpeggionists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two arpeggionists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("arpeggionist starts a gig, and a refused arpeggionist does not supply category or count", () => {
  expect(isGigCommand("need an arpeggionist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 arpeggionists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an arpeggionist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no arpeggionists needed").category).toBeUndefined();
});

test("an arpeggionist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an arpeggionistx in Brooklyn, $50/hr").category).toBeUndefined();
});
