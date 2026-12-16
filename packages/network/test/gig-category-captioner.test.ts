import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a captioner gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a captioner in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 captioners in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two captioners in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need captioning in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("a captioner starts a gig and a refused captioner does not set the category", () => {
  expect(isGigCommand("need a captioner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 captioners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a captioner?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a captioner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no captioners needed").category).toBeUndefined();
});

test("a captioner lookalike does not read as audio_video", () => {
  expect(parseGigPosting("post a gig: need a captionerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
