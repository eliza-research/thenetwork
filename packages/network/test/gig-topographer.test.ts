import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular topographer gig starts intake with category and skill", () => {
  expect(isGigCommand("need a topographer in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need a topographer in Brooklyn, $80/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["topography"],
  });
});

test("counted topographers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 topographers in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need 2 topographers in Brooklyn, $80/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["topography"],
  });
  expect(parseGigPosting("need two topographers in Brooklyn, $80/hr").slots).toBe(2);
});

test("a refused topographer never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a topographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no topographers needed").category).toBeUndefined();
});

test("a topographer offering topography reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a topographer offering topography in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["topography"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a topographer?")).toBe(false);
  expect(isGigCommand("need two topographers in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need topography for my lot")).toBe(false);
  expect(parseGigPosting("i need topography for my lot").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a topographerx in Brooklyn, $80/hr").category).toBeUndefined();
});
