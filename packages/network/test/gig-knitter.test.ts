import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a knitter gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a knitter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need knitting in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated knitter count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need a knitter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 knitters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two knitters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 knitters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two knitters in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two knitters?")).toBe(false);
});

test("a knitter offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a knitter offering custom sweaters in Brooklyn")).toMatchObject({
    side: "offering", category: "creative",
  });
});
