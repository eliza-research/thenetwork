import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a singular crocheter gig starts intake with category and skill", () => {
  expect(isGigCommand("need a crocheter in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a crocheter in Brooklyn, $50/hr")).toMatchObject({
    category: "creative",
    skills: ["crocheting"],
  });
});

test("counted crocheters read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 crocheters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 crocheters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
    skills: ["crocheting"],
  });
  expect(parseGigPosting("need two crocheters in Brooklyn, $50/hr").slots).toBe(2);
});

test("a crocheter offering crocheting reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a crocheter offering crocheting custom blankets in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
    skills: ["crocheting"],
  });
});

test("questions and lookalikes stay excluded", () => {
  expect(isGigCommand("Do you need a crocheter?")).toBe(false);
  expect(isGigCommand("need two crocheters in Brooklyn?")).toBe(false);
  expect(isGigCommand("i need crochet hooks for a blanket")).toBe(false);
  expect(parseGigPosting("i need crochet hooks for a blanket").category).toBeUndefined();
});
