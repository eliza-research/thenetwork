import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a flugelhornist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a flugelhornist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 flugelhornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two flugelhornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("flugelhornist starts a gig, and a refused flugelhornist does not supply category or count", () => {
  expect(isGigCommand("need a flugelhornist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 flugelhornists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a flugelhornist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no flugelhornists needed").category).toBeUndefined();
});

test("a flugelhornist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a flugelhornistx in Brooklyn, $50/hr").category).toBeUndefined();
});
