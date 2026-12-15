import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("audio and sound engineer requests reach gig intake", () => {
  expect(isGigCommand("need an audio engineer in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("looking for a sound engineer in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need a freelance sound engineer for Saturday")).toBe(true);
  expect(isGigCommand("Do you need an audio engineer?")).toBe(false);
});

test("counted audio/sound engineers read as slots with category and skill", () => {
  expect(isGigCommand("need 2 audio engineers in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need 2 audio engineers in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, category: "audio_video", skills: ["audio_engineer"],
  });
  expect(parseGigPosting("post a gig: need two sound engineers in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, category: "audio_video", skills: ["audio_engineer"],
  });
  expect(parseGigPosting("need a sound engineer in Brooklyn, $60/hr")).toMatchObject({
    category: "audio_video", skills: ["audio_engineer"],
  });
});
