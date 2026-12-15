import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a haberdasher gig reads like a tailor/stylist gig", () => {
  expect(parseGigPosting("post a gig: need a haberdasher in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 haberdashers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two haberdashers in Brooklyn, $50/hr")).toBe(true);
  expect(parseNaturalGigIntent("I'm a haberdasher offering fittings")).toMatchObject({ side: "offering", category: "creative" });
});

test("a haberdasher lookalike does not read as a gig role", () => {
  expect(parseGigPosting("post a gig: need a haberdasherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a haberdasherx offering fittings")).toBeUndefined();
});
