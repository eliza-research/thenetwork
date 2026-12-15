import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a soapmaker gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a soapmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a soap maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 soapmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("soapmaker counts read as slots and reach gig intake", () => {
  expect(parseGigPosting("post a gig: need 2 soapmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two soap makers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a soapmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 soapmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two soapmakers?")).toBe(false);
});

test("a soapmaker offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a soapmaker offering handmade soap in Brooklyn, $50/hr")).toMatchObject({
    side: "offering",
    category: "creative",
  });
});

test("bare soap or a soapmaker lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need soap in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a soapmakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
