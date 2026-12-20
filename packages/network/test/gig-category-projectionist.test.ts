import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a projectionist gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a projectionist in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 projectionists in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two projectionists in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a projectionist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three projectionists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no projectionists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a projectionistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two projectionists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a projectionist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
