import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular paver gig starts intake with category and skill", () => {
  expect(isGigCommand("need a paver in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a paver in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["paving"],
  });
});

test("counted pavers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 pavers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 pavers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["paving"],
  });
  expect(parseGigPosting("need two pavers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a paver offering paving reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a paver offering paving in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["paving"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a paver?")).toBe(false);
  expect(isGigCommand("need two pavers in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need paving stones for the driveway")).toBe(false);
  expect(parseGigPosting("i need paving stones for the driveway").category).toBeUndefined();
});
