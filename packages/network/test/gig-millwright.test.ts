import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("millwright gigs start intake like handyman gigs", () => {
  expect(isGigCommand("i need a millwright in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("i need a millwright in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving",
    skills: ["millwright"],
  });
});

test("counted millwrights read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 millwrights in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 millwrights in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "labor_moving",
    skills: ["millwright"],
  });
  expect(parseGigPosting("need two millwrights in Brooklyn, $50/hr").slots).toBe(2);
});

test("a millwright offering services reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a millwright offering millwright services")).toMatchObject({
    side: "offering",
    category: "labor_moving",
    skills: ["millwright"],
  });
});

test("questions, refusals, and lookalikes stay excluded", () => {
  expect(isGigCommand("do you need a millwright?")).toBe(false);
  expect(isGigCommand("i need a mill in Brooklyn")).toBe(false);
  const refused = parseGigPosting("need 2 movers, no millwrights, in Brooklyn, $50/hr");
  expect(refused.slots).toBe(2);
  expect(refused.skills ?? []).not.toContain("millwright");
});
