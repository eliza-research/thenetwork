import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("fl studio and cubase read as audio_video gig skills like audio", () => {
  expect(gig("fl studio")).toMatchObject({ category: "audio_video", skills: ["fl studio"] });
  expect(gig("cubase")).toMatchObject({ category: "audio_video", skills: ["cubase"] });
  expect(gig("fl studio and cubase")).toMatchObject({ category: "audio_video", skills: ["fl studio", "cubase"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("a studio apartment").skills).toBeUndefined();
});
