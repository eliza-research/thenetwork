import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a zitherist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a zitherist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 zitherists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two zitherists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("zitherist start, counted, and refused forms", () => {
  expect(isGigCommand("need a zitherist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 zitherists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a zitherist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a zitherist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no zitherists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two zitherists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a zitherist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a zitheristx in Brooklyn, $50/hr").category).toBeUndefined();
});
