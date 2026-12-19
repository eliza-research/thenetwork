import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular braider gig starts intake with category and skill", () => {
  expect(isGigCommand("need a braider in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a braider in Brooklyn, $50/hr")).toMatchObject({
    category: "creative",
    skills: ["braiding"],
  });
});

test("counted braiders read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 braiders in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 braiders in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
    skills: ["braiding"],
  });
  expect(parseGigPosting("need two braiders in Brooklyn, $50/hr").slots).toBe(2);
});

test("a braider offering braiding reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a braider offering braiding knotless styles in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
    skills: ["braiding"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a braider?")).toBe(false);
  expect(isGigCommand("need two braiders in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need braids for a party")).toBe(false);
  expect(parseGigPosting("i need braids for a party").category).toBeUndefined();
});
