import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("cabinetmaker gigs start intake like handyman gigs", () => {
  expect(isGigCommand("i need a cabinetmaker in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("i need a cabinetmaker in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", skills: ["cabinetmaking"],
  });
});

test("counted cabinetmakers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 cabinetmakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 cabinetmakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving", skills: ["cabinetmaking"],
  });
  expect(parseGigPosting("need two cabinetmakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving", skills: ["cabinetmaking"],
  });
});

test("a cabinetmaker offering services reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a cabinetmaker offering custom cabinets")).toMatchObject({
    side: "offering", category: "labor_moving", skills: ["cabinetmaking"],
  });
});

test("questions, refusals, and lookalikes stay excluded", () => {
  expect(isGigCommand("do you need a cabinetmaker?")).toBe(false);
  expect(isGigCommand("i need a cabinet for my kitchen")).toBe(false);
  const refused = parseGigPosting("need 2 movers, no cabinetmakers, in Brooklyn, $50/hr");
  expect(refused.slots).toBe(2);
  expect(refused.skills ?? []).not.toContain("cabinetmaking");
});
