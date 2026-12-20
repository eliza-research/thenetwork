import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a rapper gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a rapper in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 rappers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two rappers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 djs, not a rapper")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need a magician for three rappers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no rappers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a rapperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two rappers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a rapper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a dj in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
