import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a filmmaker gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a filmmaker in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 filmmakers in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a dj in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("the requested filmmaker count is read as slots", () => {
  expect(parseGigPosting("post a gig: need 2 filmmakers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two filmmakers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: no filmmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for filmmakers").category).toBe("tutoring");
});

test("other gig categories and misspellings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a filmmakerr in Brooklyn, $50/hr").category).toBeUndefined();
});
