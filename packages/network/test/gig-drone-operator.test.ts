import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a drone operator or pilot request reaches gig intake like a videographer", () => {
  expect(isGigCommand("need a drone operator in Brooklyn, $75/hr")).toBe(true);
  expect(isGigCommand("need a drone pilot in Brooklyn, $75/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance drone operator in Brooklyn, $75/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a drone operator in Brooklyn, $75/hr")).toMatchObject({
    title: "drone operator", category: "audio_video", skills: ["drone_operation"],
  });
  expect(parseGigPosting("post a gig: need a drone pilot in Brooklyn, $75/hr")).toMatchObject({
    title: "drone pilot", category: "audio_video", skills: ["drone_operation"],
  });
});

test("counted drone operators and pilots read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 drone operators in Brooklyn, $75/hr")).toBe(true);
  expect(isGigCommand("need two drone pilots in Brooklyn, $75/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 drone operators in Brooklyn, $75/hr")).toMatchObject({
    slots: 2, category: "audio_video", skills: ["drone_operation"],
  });
  expect(parseGigPosting("post a gig: need two drone pilots in Brooklyn, $75/hr").slots).toBe(2);
});

test("a drone operator offering services reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a drone operator offering aerial footage, $75/hr")).toMatchObject({
    side: "offering", category: "audio_video", skills: ["drone_operation"],
  });
  expect(parseNaturalGigIntent("I'm a drone pilot available for booking, $75/hr")?.side).toBe("offering");
});

test("a bare drone mention or a question is not a gig command", () => {
  expect(isGigCommand("need a drone for my kid")).toBe(false);
  expect(isGigCommand("Do you need a drone operator?")).toBe(false);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, not 2 drone operators").slots).toBeUndefined();
});
