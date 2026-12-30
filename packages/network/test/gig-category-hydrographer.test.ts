import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular hydrographer gig starts intake with category and skill", () => {
  expect(isGigCommand("need a hydrographer in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need a hydrographer in Brooklyn, $80/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["hydrography"],
  });
});

test("counted hydrographers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 hydrographers in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need 2 hydrographers in Brooklyn, $80/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["hydrography"],
  });
  expect(parseGigPosting("need two hydrographers in Brooklyn, $80/hr").slots).toBe(2);
});

test("a refused hydrographer never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hydrographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no hydrographers needed").category).toBeUndefined();
});

test("a hydrographer offering hydrography reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a hydrographer offering hydrography in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["hydrography"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a hydrographer?")).toBe(false);
  expect(isGigCommand("need two hydrographers in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need hydrography for my lot")).toBe(false);
  expect(parseGigPosting("i need hydrography for my lot").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hydrographerx in Brooklyn, $80/hr").category).toBeUndefined();
});
