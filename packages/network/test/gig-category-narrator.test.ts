import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a narrator gig reads as audio_video, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a narrator in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 narrators in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
  expect(isGigCommand("need two narrators in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two narrators in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
});

test("the requested count belongs to the worker role for narrators", () => {
  expect(parseGigPosting("not two narrators, need three videographers")).toMatchObject({ slots: 3, category: "audio_video" });
  expect(parseGigPosting("need a videographer to help three narrators").slots).toBeUndefined();
  expect(isGigCommand("Do you need two narrators?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
