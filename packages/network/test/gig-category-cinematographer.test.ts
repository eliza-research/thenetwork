import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cinematographer gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a cinematographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need cinematographers in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 cinematographers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two cinematographers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need cinematography in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cinematographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three cinematographers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no cinematographers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cinematography needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not cinematography")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a cinematographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need cinematographyx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cinema in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a cinematographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two cinematographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cinematographer?")).toBe(false);
});

test("hiring, bare-plural and postposed-refusal cinematographer forms", () => {
  expect(isGigCommand("hiring a cinematographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring cinematographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need cinematographers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: cinematographers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: cinematography is not needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
