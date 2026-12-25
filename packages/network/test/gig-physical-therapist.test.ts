import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular physical therapist gig starts intake with category and skill", () => {
  expect(isGigCommand("need a physical therapist in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need a physical therapist in Brooklyn, $80/hr")).toMatchObject({
    category: "tutoring",
    skills: ["physical therapy"],
  });
});

test("counted physical therapists read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 physical therapists in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need 2 physical therapists in Brooklyn, $80/hr")).toMatchObject({
    slots: 2,
    category: "tutoring",
    skills: ["physical therapy"],
  });
  expect(parseGigPosting("need two physical therapists in Brooklyn, $80/hr").slots).toBe(2);
});

test("a physical therapist offering physical therapy reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a physical therapist offering physical therapy in Brooklyn")).toMatchObject({
    side: "offering",
    category: "tutoring",
    skills: ["physical therapy"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a physical therapist?")).toBe(false);
  expect(isGigCommand("need two physical therapists in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need physical therapy for my knee")).toBe(false);
  expect(parseGigPosting("i need physical therapy for my knee").category).toBeUndefined();
});
