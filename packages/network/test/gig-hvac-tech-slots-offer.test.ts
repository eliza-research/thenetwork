import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a counted hvac tech request reads as gig slots like plumbers/electricians", () => {
  expect(parseGigPosting("need 2 hvac techs in Brooklyn, $80/hr").slots).toBe(2);
  expect(parseGigPosting("need 3 hvac technicians in Brooklyn, $80/hr").slots).toBe(3);
  expect(parseGigPosting("need two hvac techs in Brooklyn, $80/hr").slots).toBe(2);
  expect(isGigCommand("need 2 hvac techs in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("post a gig: $80 hvac tech in Brooklyn").slots).toBeUndefined();
});

test("an hvac tech offering work reads as a natural gig offer like an electrician", () => {
  expect(parseNaturalGigIntent("I'm an hvac tech offering repairs in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm an hvac technician available for work")?.side).toBe("offering");
  expect(parseNaturalGigIntent("offering hvac services in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("offering hvac repair in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I need an hvac tech for my furnace")).toBeUndefined();
});
