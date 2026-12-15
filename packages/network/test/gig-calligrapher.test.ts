import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a calligrapher request reaches gig intake like a bartender request", () => {
  expect(isGigCommand("need a calligrapher in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance calligrapher in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need a calligrapher in Brooklyn, $60/hr")).toMatchObject({
    title: "calligrapher", category: "creative", skills: ["calligraphy"],
  });
});

test("counted calligraphers keep their slots, digit or spelled", () => {
  expect(isGigCommand("need 2 calligraphers in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need two calligraphers in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 calligraphers in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["calligraphy"],
  });
  expect(parseGigPosting("post a gig: need two calligraphers in Brooklyn, $60/hr").slots).toBe(2);
});

test("a calligrapher offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a calligrapher offering wedding signage in Brooklyn")).toMatchObject({
    side: "offering", category: "creative", skills: ["calligraphy"],
  });
  expect(parseNaturalGigIntent("offering calligraphy for weddings")).toMatchObject({
    side: "offering", category: "creative", skills: ["calligraphy"],
  });
  expect(parseNaturalGigIntent("available for calligraphy this weekend")).toMatchObject({
    side: "offering", category: "creative", skills: ["calligraphy"],
  });
});

test("questions, refusals, and lookalikes stay unchanged", () => {
  expect(isGigCommand("need a calligrapher?")).toBe(false);
  expect(isGigCommand("Do you need two calligraphers?")).toBe(false);
  expect(isGigCommand("need a calligraphic pen")).toBe(false);
  const refused = parseGigPosting("post a gig: need a photographer, not a calligrapher, in Brooklyn, $50/hr");
  expect(refused.category).toBe("photography");
  expect(refused.skills).toEqual(["photography"]);
  expect(parseGigPosting("post a gig: need a photographer, no calligraphy needed, $50/hr").skills)
    .toEqual(["photography"]);
});
