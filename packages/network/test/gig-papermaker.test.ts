import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a papermaker gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a papermaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a paper maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need papermaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated papermaker count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need a papermaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 papermakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two papermakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 papermakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two papermakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two papermakers?")).toBe(false);
});

test("a papermaker offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a papermaker offering handmade paper in Brooklyn")).toMatchObject({
    side: "offering", category: "creative",
  });
});
