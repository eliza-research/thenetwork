import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a boilermaker gig starts intake like a handyman gig", () => {
  expect(isGigCommand("i need a boilermaker in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("i need a boilermaker in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", skills: ["boilermaking"],
  });
  expect(isGigCommand("i need a handyman in Brooklyn, $50/hr")).toBe(true);
});

test("counted boilermakers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 boilermakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 boilermakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving", skills: ["boilermaking"],
  });
  expect(isGigCommand("need two boilermakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two boilermakers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a boilermaker offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a boilermaker offering repairs")).toMatchObject({
    side: "offering", category: "labor_moving", skills: ["boilermaking"],
  });
});

test("questions, refusals and lookalikes stay excluded", () => {
  expect(isGigCommand("do you need a boilermaker?")).toBe(false);
  expect(isGigCommand("i need a boiler in Brooklyn, $50/hr")).toBe(false);
  const refused = parseGigPosting("need 2 movers in Brooklyn, no boilermakers, $50/hr");
  expect(refused.slots).toBe(2);
  expect(refused.skills ?? []).not.toContain("boilermaking");
});
