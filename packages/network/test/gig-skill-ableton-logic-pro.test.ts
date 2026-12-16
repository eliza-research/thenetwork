import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ableton and logic pro read as audio_video gig skills like audio", () => {
  expect(gig("ableton")).toMatchObject({ category: "audio_video", skills: ["ableton"] });
  expect(gig("ableton live")).toMatchObject({ category: "audio_video", skills: ["ableton"] });
  expect(gig("logic pro")).toMatchObject({ category: "audio_video", skills: ["logic pro"] });
  expect(gig("ableton and logic pro")).toMatchObject({ category: "audio_video", skills: ["ableton", "logic pro"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("a logic puzzle").skills).toBeUndefined();
});
