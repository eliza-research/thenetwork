import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("avid pro tools and presonus studio one read as audio_video gig skills like audio", () => {
  expect(gig("avid pro tools")).toMatchObject({ category: "audio_video", skills: ["pro_tools"] });
  expect(gig("avid pro tools sessions")).toMatchObject({ category: "audio_video", skills: ["pro_tools"] });
  expect(gig("presonus studio one")).toMatchObject({ category: "audio_video", skills: ["studio_one"] });
  expect(gig("avid pro tools and presonus studio one")).toMatchObject({ category: "audio_video", skills: ["pro_tools", "studio_one"] });
  expect(gig("avid protools")).toMatchObject({ category: "audio_video", skills: ["pro_tools"] });
  expect(gig("avid pro-tools")).toMatchObject({ category: "audio_video", skills: ["pro_tools"] });
  expect(gig("presonus studio-one")).toMatchObject({ category: "audio_video", skills: ["studio_one"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("pro tools for the kitchen").skills).toBeUndefined();
  expect(gig("studio one").skills).toBeUndefined();
});
