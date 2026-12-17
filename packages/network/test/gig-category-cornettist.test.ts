import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cornettist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a cornettist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cornettists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cornettists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("cornettist starts a gig, and a refused cornettist does not supply category or count", () => {
  expect(isGigCommand("need a cornettist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cornettists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a cornettist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no cornettists needed").category).toBeUndefined();
});

test("a cornettist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a cornettistx in Brooklyn, $50/hr").category).toBeUndefined();
});
