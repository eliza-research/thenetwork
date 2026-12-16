import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("garageband and audacity audio read as audio_video gig skills like audio", () => {
  expect(gig("garageband")).toMatchObject({ category: "audio_video", skills: ["garageband"] });
  expect(gig("audacity audio")).toMatchObject({ category: "audio_video", skills: ["audacity"] });
  expect(gig("audacity podcasts")).toMatchObject({ category: "audio_video", skills: ["audacity"] });
  expect(gig("garageband and audacity editing")).toMatchObject({ category: "audio_video", skills: ["garageband", "audacity"] });
  expect(gig("audacity editor")).toMatchObject({ category: "audio_video", skills: ["audacity"] });
  expect(gig("editing in audacity")).toMatchObject({ category: "audio_video", skills: ["audacity"] });
  expect(gig("audio editing with audacity")).toMatchObject({ category: "audio_video", skills: ["audacity"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("audacity").skills).toBeUndefined();
  expect(gig("a garage band").category).toBe("creative");
  expect(gig("a garage band").skills).toBeUndefined();
});
