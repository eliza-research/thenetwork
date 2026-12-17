import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bombardist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a bombardist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bombardists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bombardists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a bare bombardist request starts a gig and a refused one does not count", () => {
  expect(isGigCommand("need a bombardist in Brooklyn")).toBe(true);
  expect(parseGigPosting("post a gig: not two bombardists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a bombardist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bombardistx in Brooklyn, $50/hr").category).toBeUndefined();
});
