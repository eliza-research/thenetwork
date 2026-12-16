import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("filmora and vegas pro read as audio_video gig skills like audio", () => {
  expect(gig("filmora")).toMatchObject({ category: "audio_video", skills: ["filmora"] });
  expect(gig("filmora videos")).toMatchObject({ category: "audio_video", skills: ["filmora"] });
  expect(gig("vegas pro")).toMatchObject({ category: "audio_video", skills: ["vegas_pro"] });
  expect(gig("filmora and vegas pro edits")).toMatchObject({ category: "audio_video", skills: ["filmora", "vegas_pro"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("vegas").skills).toBeUndefined();
});
