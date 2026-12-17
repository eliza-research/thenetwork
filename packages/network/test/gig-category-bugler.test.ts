import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bugler gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a bugler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 buglers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two buglers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("bugler starts a gig, and a refused bugler does not supply category or count", () => {
  expect(isGigCommand("need a bugler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 buglers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bugler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no buglers needed").category).toBeUndefined();
});

test("a bugler lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a buglerx in Brooklyn, $50/hr").category).toBeUndefined();
});
