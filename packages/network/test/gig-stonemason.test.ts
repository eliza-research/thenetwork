import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stonemason gig starts intake like a handyman gig", () => {
  expect(isGigCommand("i need a stonemason in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("i need a stonemason in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["stonemasonry"],
  });
});

test("counted stonemasons read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 stonemasons in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 stonemasons in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["stonemasonry"],
  });
  expect(parseGigPosting("need two stonemasons in Brooklyn, $50/hr").slots).toBe(2);
});

test("a stonemason offering services reads as an offerer", () => {
  expect(parseNaturalGigIntent("I'm a stonemason offering stonework in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["stonemasonry"],
  });
});

test("questions, refusals, and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a stonemason?")).toBe(false);
  expect(isGigCommand("i need a stone in Brooklyn")).toBe(false);
  const refused = parseGigPosting("post a gig: need 2 movers, no stonemasons, $50/hr");
  expect(refused.slots).toBe(2);
  expect(refused.skills ?? []).not.toContain("stonemasonry");
});
