import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a turntablist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a turntablist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 turntablists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a dj in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("turntablists are a counted gig role and start a gig command", () => {
  expect(parseGigPosting("post a gig: need 2 turntablists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two turntablists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a turntablist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 turntablists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a turntablist?")).toBe(false);
});

test("a refused turntablist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not 3 turntablists")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no turntablists needed").category).toBeUndefined();
});

test("a turntablist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a turntablistx in Brooklyn, $50/hr").category).toBeUndefined();
});
