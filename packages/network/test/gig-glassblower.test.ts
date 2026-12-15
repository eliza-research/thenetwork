import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a glassblower gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a glassblower in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 glassblowers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: glassblowing demo in Brooklyn, $50/hr").category).toBe("creative");
});

test("glassblower requests start gig intake and counted ones read their slots", () => {
  expect(isGigCommand("need a glassblower in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 glassblowers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 glassblowers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two glassblowers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need a glassblower?")).toBe(false);
});

test("a glassblower offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a glassblower offering custom vases")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a glassblower offering custom vases")?.category).toBe("creative");
});

test("a glassblower lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a glassblowerx in Brooklyn, $50/hr").category).toBeUndefined();
});
