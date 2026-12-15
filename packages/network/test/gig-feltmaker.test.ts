import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a feltmaker gig reads as creative like a stylist gig", () => {
  expect(parseGigPosting("post a gig: need a feltmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 feltmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("feltmaker counts and singular requests reach gig intake", () => {
  expect(isGigCommand("need a feltmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 feltmakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 feltmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two feltmakers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a feltmaker offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a feltmaker offering custom felt hats in Brooklyn, $50/hr")).toMatchObject({
    side: "offering",
    category: "creative",
  });
});

test("a feltmaker lookalike does not read as a feltmaker gig", () => {
  expect(parseGigPosting("post a gig: need a feltmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a feltmakerx in Brooklyn, $50/hr")).toBe(false);
});
