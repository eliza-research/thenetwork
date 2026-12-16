import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("camtasia and reason studios read as audio_video gig skills like audio", () => {
  expect(gig("camtasia")).toMatchObject({ category: "audio_video", skills: ["camtasia"] });
  expect(gig("camtasia recordings")).toMatchObject({ category: "audio_video", skills: ["camtasia"] });
  expect(gig("reason studios")).toMatchObject({ category: "audio_video", skills: ["reason_studios"] });
  expect(gig("camtasia tutorials and reason studios tracks")).toMatchObject({ category: "audio_video", skills: ["camtasia", "reason_studios"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("reason").skills).toBeUndefined();
});
