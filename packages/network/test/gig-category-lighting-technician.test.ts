import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lighting technician gig reads as audio_video, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a lighting technician in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 lighting technicians in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
  expect(isGigCommand("need two lighting technicians in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two lighting technicians in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
});

test("the requested count belongs to the worker role for lighting technicians", () => {
  expect(parseGigPosting("not two lighting technicians, need three videographers")).toMatchObject({ slots: 3, category: "audio_video" });
  expect(parseGigPosting("need a videographer to help three lighting technicians").slots).toBeUndefined();
  expect(isGigCommand("Do you need two lighting technicians?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
