import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular screenwriter gig starts intake with category and skill", () => {
  expect(isGigCommand("need a screenwriter in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a screenwriter in Brooklyn, $50/hr")).toMatchObject({
    category: "creative",
    skills: ["screenwriting"],
  });
});

test("counted screenwriters read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 screenwriters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 screenwriters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
    skills: ["screenwriting"],
  });
  expect(parseGigPosting("need two screenwriters in Brooklyn, $50/hr").slots).toBe(2);
});

test("a screenwriter offering screenwriting reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a screenwriter offering screenwriting for short films in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
    skills: ["screenwriting"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a screenwriter?")).toBe(false);
  expect(isGigCommand("need two screenwriters in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need a screen for my laptop")).toBe(false);
  expect(parseGigPosting("i need a screen for my laptop").category).toBeUndefined();
});
