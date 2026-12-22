import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a commentator gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a commentator in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 commentators in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two commentators in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need commentary in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentary work in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentary-work in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentary working in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentarywork in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentary_work in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentating in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentating work in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need commentator work in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a commentator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three commentators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no commentators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no commentary needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no commentary work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not commentary work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not commentary-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not commentarywork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not commentary_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not commentating work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a commentatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a commentaryx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a comment in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a commentator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two commentators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a commentator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
