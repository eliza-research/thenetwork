import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("counted pest control technicians read slots like counted plumbers, digit or spelled", () => {
  expect(isGigCommand("need 2 pest control technicians in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need 2 pest control technicians in Brooklyn, $60/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving", skills: ["pest_control"] });
  expect(isGigCommand("need two pest control technicians in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need two pest control technicians in Brooklyn, $60/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving", skills: ["pest_control"] });
});

test("a singular pest control technician reaches gig intake like a handyman", () => {
  expect(isGigCommand("need a pest control technician in Brooklyn, $60/hr")).toBe(true);
  expect(parseGigPosting("need a pest control technician in Brooklyn, $60/hr"))
    .toMatchObject({ category: "labor_moving", skills: ["pest_control"] });
});

test("a pest control technician offering services reads as a gig offering like a plumber", () => {
  expect(parseNaturalGigIntent("I'm a pest control technician offering pest control services in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["pest_control"] });
});

test("lookalikes, refusals and questions do not read as pest control technician gigs", () => {
  expect(isGigCommand("need 2 pest control technicianz in Brooklyn, $60/hr")).toBe(false);
  expect(parseGigPosting("need 2 pest control technicianz in Brooklyn, $60/hr").slots).toBeUndefined();
  expect(isGigCommand("need 2 pest controllers in Brooklyn, $60/hr")).toBe(false);
  expect(isGigCommand("need a pest control technician in Brooklyn?")).toBe(false);
  expect(parseGigPosting("post a gig: not looking for 2 pest control technicians in Brooklyn, $60/hr").slots)
    .toBeUndefined();
});
