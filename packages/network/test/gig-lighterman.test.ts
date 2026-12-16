import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a lighterman gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a lighterman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lightermen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("lighterman counts reach gig intake as slots, digit or spelled", () => {
  expect(isGigCommand("need a lighterman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lightermen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lightermen in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 lightermen in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two lightermen in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a lighterman in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a lighterman offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a lighterman offering barge work")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
});

test("a lighter lookalike does not read as a lighterman gig", () => {
  expect(isGigCommand("need a lighter in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a lightermanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need two lightermen?")).toBe(false);
});
