import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a xiaoist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a xiaoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 xiaoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two xiaoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("xiaoist starts a gig, and a refused xiaoist does not supply category or count", () => {
  expect(isGigCommand("need a xiaoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 xiaoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a xiaoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no xiaoists needed").category).toBeUndefined();
});

test("a xiaoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a xiaoistx in Brooklyn, $50/hr").category).toBeUndefined();
});
