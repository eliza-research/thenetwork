import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular mediator gig starts intake with category and skill", () => {
  expect(isGigCommand("need a mediator in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a mediator in Brooklyn, $50/hr")).toMatchObject({
    category: "writing_ops",
    skills: ["mediation"],
  });
});

test("counted mediators read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 mediators in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 mediators in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "writing_ops",
    skills: ["mediation"],
  });
  expect(parseGigPosting("need two mediators in Brooklyn, $50/hr").slots).toBe(2);
});

test("a mediator offering mediation reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a mediator offering mediation for local disputes in Brooklyn")).toMatchObject({
    side: "offering",
    category: "writing_ops",
    skills: ["mediation"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a mediator?")).toBe(false);
  expect(isGigCommand("need two mediators in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need mediation software for my office")).toBe(false);
  expect(parseGigPosting("i need mediation software for my office").category).toBeUndefined();
});
