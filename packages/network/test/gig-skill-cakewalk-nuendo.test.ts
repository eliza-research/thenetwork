import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("cakewalk sessions and nuendo read as audio_video gig skills like audio", () => {
  expect(gig("cakewalk sessions")).toMatchObject({ category: "audio_video", skills: ["cakewalk"] });
  expect(gig("cakewalk daw")).toMatchObject({ category: "audio_video", skills: ["cakewalk"] });
  expect(gig("nuendo")).toMatchObject({ category: "audio_video", skills: ["nuendo"] });
  expect(gig("cakewalk projects and nuendo sessions")).toMatchObject({ category: "audio_video", skills: ["cakewalk", "nuendo"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("audio").category).toBe("audio_video");
  expect(gig("audio").skills).toBeUndefined();
  expect(gig("a cakewalk").skills).toBeUndefined();
});
