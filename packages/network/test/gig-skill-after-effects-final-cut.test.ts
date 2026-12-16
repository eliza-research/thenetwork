import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("after effects editor and final cut pro read as audio_video gig skills like videography", () => {
  expect(gig("after effects editor")).toMatchObject({ category: "audio_video", skills: ["after-effects"] });
  expect(gig("adobe after effects")).toMatchObject({ category: "audio_video", skills: ["after-effects"] });
  expect(gig("after effects animation")).toMatchObject({ category: "audio_video", skills: ["after-effects"] });
  expect(gig("final cut pro")).toMatchObject({ category: "audio_video", skills: ["final-cut"] });
  expect(gig("after effects editor and final cut pro")).toMatchObject({ category: "audio_video", skills: ["after-effects", "final-cut"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("videographer").skills).toEqual(["videography"]);
  expect(gig("cleanup crew for after effects of the storm").skills).toBeUndefined();
  expect(gig("cleanup crew for after effects of the storm").category).not.toBe("audio_video");
  expect(gig("therapist for after effects of divorce").skills).toBeUndefined();
  expect(gig("final cut of the ribbon").skills).toBeUndefined();
});
