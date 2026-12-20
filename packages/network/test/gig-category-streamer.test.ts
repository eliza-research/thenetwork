import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a streamer gig reads as audio_video like a videographer or dj gig", () => {
  expect(parseGigPosting("post a gig: need a streamer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 streamers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two streamers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a dj in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a streamer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three streamers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no streamers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a streamerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two streamers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a streamer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
