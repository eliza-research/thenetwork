import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gaffer gig reads as audio_video, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a gaffer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 gaffers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
  expect(isGigCommand("need two gaffers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two gaffers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "audio_video" });
});

test("the requested count belongs to the worker role for gaffers", () => {
  expect(parseGigPosting("not two gaffers, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three gaffers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two gaffers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
