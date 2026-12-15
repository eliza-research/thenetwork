import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("nutritionist and dietitian gig requests reach gig intake like sibling trades", () => {
  expect(isGigCommand("need a nutritionist, $80/hr remote")).toBe(true);
  expect(isGigCommand("need a dietitian, $80/hr remote")).toBe(true);
  expect(isGigCommand("need 2 dietitians, $80/hr remote")).toBe(true);
  expect(isGigCommand("need two nutritionists, $80/hr remote")).toBe(true);
  expect(isGigCommand("need 2 dietitians?")).toBe(false);
});

test("counted nutritionist and dietitian roles read as slots, refused roles do not", () => {
  expect(parseGigPosting("need 2 dietitians, $80/hr remote").slots).toBe(2);
  expect(parseGigPosting("need two nutritionists, $80/hr remote").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 photographers, not 3 dietitians, $50/hr").slots).toBe(2);
});

test("a nutritionist or dietitian offering services reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a dietitian offering meal-plan consults")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a nutritionist offering meal-plan consults")?.side).toBe("offering");
});
