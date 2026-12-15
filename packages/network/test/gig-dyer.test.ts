import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a dyer gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a dyer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need dyeing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated dyer count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need a dyer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 dyers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two dyers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 dyers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two dyers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two dyers?")).toBe(false);
});

test("a dyer offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a dyer offering custom dyeing in Brooklyn")).toMatchObject({
    side: "offering", category: "creative",
  });
});
