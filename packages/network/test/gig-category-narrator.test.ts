import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a narrator gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a narrator in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 narrators in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two narrators in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need narration in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("narrator starts a gig and a refused narrator does not", () => {
  expect(isGigCommand("need a narrator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 narrators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a narrator?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a narrator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no narrators needed").category).toBeUndefined();
});

test("a narrator offering services reads as offering", () => {
  expect(parseNaturalGigIntent("I'm a narrator offering narration for audiobooks")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a narrator offering narration for audiobooks")?.category).toBe("audio_video");
});
