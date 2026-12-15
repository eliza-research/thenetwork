import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a fence installer gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a fence installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a handyman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a fence installer?")).toBe(false);
});

test("a stated fence installer count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 fence installers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 fence installers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need two fence installers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two fence installers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a fence installer in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a fence installer gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a fence installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fence repair in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a fence installer offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a fence installer offering fence installation in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("I'm a handyman offering handyman services in Brooklyn"))
    .toMatchObject({ side: "offering", category: "labor_moving" });
});
