import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("adobe audition and izotope rx read as audio_video gig skills like audio", () => {
  expect(gig("adobe audition")).toMatchObject({ category: "audio_video", skills: ["adobe_audition"] });
  expect(gig("adobe audition sessions")).toMatchObject({ category: "audio_video", skills: ["adobe_audition"] });
  expect(gig("izotope plugins")).toMatchObject({ category: "audio_video", skills: ["izotope"] });
  expect(gig("adobe audition and izotope rx")).toMatchObject({ category: "audio_video", skills: ["adobe_audition", "izotope"] });
  expect(gig("izotope rx11")).toMatchObject({ category: "audio_video", skills: ["izotope"] });
  expect(gig("izotope rx10")).toMatchObject({ category: "audio_video", skills: ["izotope"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("an audition").skills).toBeUndefined();
  expect(gig("izotope").skills).toBeUndefined();
});
