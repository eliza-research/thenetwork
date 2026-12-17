import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an alphornist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an alphornist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 alphornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two alphornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("alphornist start, counted, and refused forms", () => {
  expect(isGigCommand("need an alphornist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 alphornists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an alphornist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not an alphornist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no alphornists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two alphornists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("an alphornist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an alphornistx in Brooklyn, $50/hr").category).toBeUndefined();
});
