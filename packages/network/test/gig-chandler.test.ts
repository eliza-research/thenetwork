import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a chandler gig reads like a tailor gig", () => {
  expect(isGigCommand("need a chandler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 chandlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two chandlers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a chandler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chandlers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
  });
});

test("a chandler offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a chandler offering handmade candles")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(parseNaturalGigIntent("I'm a tailor offering alterations")).toMatchObject({ side: "offering" });
});

test("a chandler lookalike does not read as a chandler gig", () => {
  expect(isGigCommand("need a chandlerx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a chandlerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a chandlerx offering handmade candles")).toBeUndefined();
});
