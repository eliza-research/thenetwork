import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("after effects and final cut pro read as audio_video gig skills like videography", () => {
  expect(gig("after effects")).toMatchObject({ category: "audio_video", skills: ["after-effects"] });
  expect(gig("final cut pro")).toMatchObject({ category: "audio_video", skills: ["final-cut"] });
  expect(gig("after effects and final cut pro")).toMatchObject({ category: "audio_video", skills: ["after-effects", "final-cut"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("videographer").skills).toEqual(["videography"]);
  expect(gig("final cut of the ribbon").skills).toBeUndefined();
});
