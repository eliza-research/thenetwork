import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bianzhongist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a bianzhongist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bianzhongists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 bianzhongist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two bianzhongists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a bianzhongist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bianzhongists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bianzhongists needed").category).toBeUndefined();
  expect(isGigCommand("need two bianzhongists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two bianzhongists?")).toBe(false);
  expect(isGigCommand("We don't need a bianzhongist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare bianzhong or a bianzhongist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bianzhong in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bianzhongistx in Brooklyn, $50/hr").category).toBeUndefined();
});
