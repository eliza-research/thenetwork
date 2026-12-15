import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a voice actor or voiceover artist gig reads as audio_video with the voiceover skill", () => {
  for (const role of ["voice actor", "voiceover artist", "voice-over artist"]) {
    expect(isGigCommand(`need a ${role}, $50/hr`)).toBe(true);
    expect(parseGigPosting(`need a ${role}, $50/hr`)).toMatchObject({
      category: "audio_video", skills: ["voiceover"],
    });
  }
  expect(isGigCommand("looking for a freelance voice actor, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a voice actor, $50/hr")).toMatchObject({
    category: "audio_video", skills: ["voiceover"],
  });
});

test("a stated count of voice actors reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 voice actors, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 voice actors, $50/hr")).toMatchObject({
    slots: 2, category: "audio_video", skills: ["voiceover"],
  });
  expect(isGigCommand("need two voiceover artists, $50/hr")).toBe(true);
  expect(parseGigPosting("need two voiceover artists, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: 2 voice actors, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 voice actors, not 3 voiceover artists, $50/hr").slots).toBe(2);
});

test("a voice actor offering work reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a voice actor offering voiceover")).toMatchObject({
    side: "offering", category: "audio_video", skills: ["voiceover"],
  });
  expect(parseNaturalGigIntent("I'm a voiceover artist offering narration")?.side).toBe("offering");
  expect(parseNaturalGigIntent("selling voiceover services")?.side).toBe("offering");
  expect(parseNaturalGigIntent("available for voiceover")?.side).toBe("offering");
});

test("questions, a bare actor, and lookalikes do not read as voice actor gigs", () => {
  expect(isGigCommand("Do you need a voice actor?")).toBe(false);
  expect(isGigCommand("need a voice actor?")).toBe(false);
  expect(isGigCommand("need an actor, $50/hr")).toBe(false);
  expect(parseGigPosting("need an actor, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a voice actorx, $50/hr")).toBe(false);
  expect(parseGigPosting("need 2 voice actorx, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: not a voice actor, need a photographer, $50/hr")).toMatchObject({
    category: "photography", skills: ["photography"],
  });
});
