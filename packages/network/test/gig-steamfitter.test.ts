import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a steamfitter gig reads as labor_moving like a plumber gig", () => {
  expect(parseGigPosting("post a gig: need a steamfitter in Brooklyn, $60/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 steamfitters in Brooklyn, $60/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a plumber in Brooklyn, $60/hr").category).toBe("labor_moving");
});

test("a counted steamfitter request reads as slots with its skill and starts gig intake", () => {
  expect(parseGigPosting("need 2 steamfitters in Brooklyn, $60/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving", skills: ["steamfitting"] });
  expect(isGigCommand("need a steamfitter in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need two steamfitters in Brooklyn, $60/hr")).toBe(true);
});

test("a steamfitter offering reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a steamfitter offering steamfitting in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["steamfitting"] });
});

test("a bare steam or a steamfitter lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a steam in Brooklyn, $60/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a steamfitterx in Brooklyn, $60/hr").category).toBeUndefined();
});
