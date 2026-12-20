import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an av tech gig reads as audio_video, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need an av tech in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 av techs in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
  expect(isGigCommand("need two av techs in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two av techs in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
});

test("the requested count belongs to the worker role for av techs", () => {
  expect(parseGigPosting("not two av techs, need three djs")).toMatchObject({ slots: 3, category: "audio_video" });
  expect(parseGigPosting("need a dj to help three av techs").slots).toBeUndefined();
  expect(isGigCommand("Do you need two av techs?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a dj in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
