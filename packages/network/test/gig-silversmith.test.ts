import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a silversmith gig starts intake and reads as creative with its skill", () => {
  expect(isGigCommand("need a silversmith in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a silversmith in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", skills: ["silversmithing"],
  });
  expect(parseGigPosting("post a gig: need silverwork in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated silversmith count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 silversmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 silversmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need two silversmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two silversmiths in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["silversmithing"],
  });
});

test("a silversmith offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a silversmith offering custom silverware")).toMatchObject({
    side: "offering", category: "creative", skills: ["silversmithing"],
  });
});

test("questions, refusals, and lookalikes do not start a silversmith gig", () => {
  expect(isGigCommand("Do you need a silversmith?")).toBe(false);
  expect(isGigCommand("need two silversmiths?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 painters in Brooklyn, $50/hr, no silversmiths").slots).toBe(2);
  expect(isGigCommand("need a silversmithy in Brooklyn, $50/hr")).toBe(false);
  expect(parseNaturalGigIntent("I'm a silversmithy offering tours")).toBeUndefined();
});
