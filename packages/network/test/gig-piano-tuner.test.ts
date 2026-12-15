import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a piano tuner request reaches gig intake like a bartender request", () => {
  expect(isGigCommand("need a piano tuner in Brooklyn, $150 fixed")).toBe(true);
  expect(isGigCommand("looking for a freelance piano tuner in Brooklyn, $150 fixed")).toBe(true);
  expect(parseGigPosting("need a piano tuner in Brooklyn, $150 fixed")).toMatchObject({
    title: "piano tuner", category: "audio_video", skills: ["piano_tuning"],
  });
});

test("counted piano tuners keep their slots, digit or spelled", () => {
  expect(isGigCommand("need 2 piano tuners in Brooklyn, $150 fixed")).toBe(true);
  expect(isGigCommand("need two piano tuners in Brooklyn, $150 fixed")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 piano tuners in Brooklyn, $150 fixed")).toMatchObject({
    slots: 2, category: "audio_video", skills: ["piano_tuning"],
  });
  expect(parseGigPosting("post a gig: need two piano tuners in Brooklyn, $150 fixed").slots).toBe(2);
});

test("a piano tuner offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a piano tuner offering piano tuning in Brooklyn")).toMatchObject({
    side: "offering", category: "audio_video", skills: ["piano_tuning"],
  });
  expect(parseNaturalGigIntent("offering piano tuning this weekend")).toMatchObject({
    side: "offering", category: "audio_video", skills: ["piano_tuning"],
  });
  expect(parseNaturalGigIntent("available for piano tuning this weekend")).toMatchObject({
    side: "offering", category: "audio_video", skills: ["piano_tuning"],
  });
});

test("questions, refusals, and lookalikes stay unchanged", () => {
  expect(isGigCommand("need a piano tuner?")).toBe(false);
  expect(isGigCommand("Do you need two piano tuners?")).toBe(false);
  expect(isGigCommand("need a piano tuning fork")).toBe(false);
  expect(isGigCommand("need a piano lesson")).toBe(false);
  const refused = parseGigPosting("post a gig: need a photographer, not a piano tuner, in Brooklyn, $50/hr");
  expect(refused.category).toBe("photography");
  expect(refused.skills).toEqual(["photography"]);
  expect(parseGigPosting("post a gig: need a photographer, no piano tuning needed, $50/hr").skills)
    .toEqual(["photography"]);
});
