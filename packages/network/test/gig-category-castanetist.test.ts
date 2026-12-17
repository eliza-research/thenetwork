import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a castanetist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a castanetist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 castanetists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two castanetists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("castanetist starts a gig, and a refused castanetist does not supply category or count", () => {
  expect(isGigCommand("need a castanetist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 castanetists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a castanetist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no castanetists needed").category).toBeUndefined();
});

test("a castanetist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a castanetistx in Brooklyn, $50/hr").category).toBeUndefined();
});
