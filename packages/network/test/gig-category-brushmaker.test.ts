import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a brushmaker gig reads as labor_moving like a handyman or painter gig", () => {
  expect(parseGigPosting("post a gig: need a brushmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 brushmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("brushmaker intake, counted slots, and natural offers work like handyman", () => {
  expect(isGigCommand("need a brushmaker in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 brushmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two brushmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseNaturalGigIntent("I'm a brushmaker offering brush repair")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a brushmaker offering brush repair")?.category).toBe("labor_moving");
});

test("a bare brush, a brushmaker lookalike, questions, and scam cues do not read as brushmaker gigs", () => {
  expect(parseGigPosting("post a gig: need a brush in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a brushmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a brushmaker in Brooklyn?")).toBe(false);
  expect(parseNaturalGigIntent("I'm a brushmaker offering brush repair, wire transfer only")).toBeUndefined();
});
