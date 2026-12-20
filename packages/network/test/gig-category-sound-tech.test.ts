import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sound tech gig reads as audio_video, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a sound tech in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 sound techs in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
  expect(isGigCommand("need two sound techs in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two sound techs in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
});

test("the requested count belongs to the worker role for sound techs", () => {
  expect(parseGigPosting("not two sound techs, need three djs")).toMatchObject({ slots: 3, category: "audio_video" });
  expect(parseGigPosting("need a dj to help three sound techs").slots).toBeUndefined();
  expect(isGigCommand("Do you need two sound techs?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a dj in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
