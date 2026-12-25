import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular floorlayer gig starts intake with category and skill", () => {
  expect(isGigCommand("need a floorlayer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a floorlayer in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["floorlaying"],
  });
});

test("counted floorlayers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 floorlayers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 floorlayers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["floorlaying"],
  });
  expect(parseGigPosting("need two floorlayers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a floorlayer offering floorlaying reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a floorlayer offering floorlaying hardwood floors in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["floorlaying"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a floorlayer?")).toBe(false);
  expect(isGigCommand("need two floorlayers in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need floor tiles for a kitchen")).toBe(false);
  expect(parseGigPosting("i need floor tiles for a kitchen").category).toBeUndefined();
});
