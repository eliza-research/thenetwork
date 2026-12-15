import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a fletcher gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a fletcher in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fletching in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated fletcher count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need a fletcher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 fletchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fletchers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 fletchers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two fletchers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two fletchers?")).toBe(false);
});

test("a fletcher offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a fletcher offering custom arrows in Brooklyn")).toMatchObject({
    side: "offering", category: "creative",
  });
});
