import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("bitwig and obs studio read as audio_video gig skills like audio", () => {
  expect(gig("bitwig")).toMatchObject({ category: "audio_video", skills: ["bitwig"] });
  expect(gig("bitwig sessions")).toMatchObject({ category: "audio_video", skills: ["bitwig"] });
  expect(gig("obs studio")).toMatchObject({ category: "audio_video", skills: ["obs_studio"] });
  expect(gig("bitwig and obs scenes")).toMatchObject({ category: "audio_video", skills: ["bitwig", "obs_studio"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("obs").skills).toBeUndefined();
});
