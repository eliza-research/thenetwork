import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("premiere pro, capcut, and davinci resolve read as audio_video gig skills like videography", () => {
  expect(gig("premiere pro")).toMatchObject({ category: "audio_video", skills: ["premiere"] });
  expect(gig("capcut")).toMatchObject({ category: "audio_video", skills: ["capcut"] });
  expect(gig("davinci resolve")).toMatchObject({ category: "audio_video", skills: ["davinci"] });
  expect(gig("premiere pro and capcut")).toMatchObject({ category: "audio_video", skills: ["premiere", "capcut"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("videographer").skills).toEqual(["videography"]);
  expect(gig("movie premiere tickets").skills).toBeUndefined();
});
