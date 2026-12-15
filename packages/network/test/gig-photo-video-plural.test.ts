import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("uncounted plural photographers/videographers keep their gig category and skill", () => {
  expect(parseGigPosting("post a gig: need photographers in Brooklyn, $50/hr")).toMatchObject({ category: "photography", skills: ["photography"] });
  expect(parseGigPosting("post a gig: need videographers in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", skills: ["videography"] });
  expect(parseGigPosting("post a gig: need photoshoots in Brooklyn, $50/hr")).toMatchObject({ category: "photography", skills: ["photography"] });
});

test("singular and counted readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr")).toMatchObject({ category: "photography", skills: ["photography"] });
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, $50/hr")).toMatchObject({ category: "photography", skills: ["photography"], slots: 2 });
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", skills: ["videography"] });
});
