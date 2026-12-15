import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular plasterer gig starts intake with category and skill", () => {
  expect(isGigCommand("need a plasterer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a plasterer in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["plastering"],
  });
});

test("counted plasterers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 plasterers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 plasterers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["plastering"],
  });
  expect(parseGigPosting("need two plasterers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a plasterer offering plastering reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a plasterer offering plastering in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["plastering"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a plasterer?")).toBe(false);
  expect(isGigCommand("need two plasterers in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need plaster for the wall")).toBe(false);
  expect(parseGigPosting("i need plaster for the wall").category).toBeUndefined();
});
