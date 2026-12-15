import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a ropemaker gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a ropemaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a rope maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ropemakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("ropemaker counts read as slots and reach gig intake", () => {
  expect(parseGigPosting("post a gig: need 2 ropemakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two rope makers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a ropemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ropemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two ropemakers?")).toBe(false);
});

test("a ropemaker offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a ropemaker offering handmade rope in Brooklyn, $50/hr")).toMatchObject({
    side: "offering",
    category: "creative",
  });
});

test("bare rope or a ropemaker lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need rope in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ropemakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
