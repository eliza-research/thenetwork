import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a salterioist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a salterioist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 salterioists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two salterioists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("salterioist starts a gig, and a refused salterioist does not supply category or count", () => {
  expect(isGigCommand("need a salterioist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 salterioists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a salterioist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no salterioists needed").category).toBeUndefined();
});

test("a salterioist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a salterioistx in Brooklyn, $50/hr").category).toBeUndefined();
});
