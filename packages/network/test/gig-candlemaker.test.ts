import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a counted candlemaker request reaches gig intake with its slot count", () => {
  expect(isGigCommand("need 2 candlemakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 candlemakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(isGigCommand("need two candle makers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two candle makers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need 2 candlemakers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a candlemaker offering reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a candlemaker offering handmade candles")).toMatchObject({
    side: "offering", category: "creative",
  });
  expect(parseNaturalGigIntent("I'm a candle maker offering handmade candles")).toMatchObject({
    side: "offering", category: "creative",
  });
});

test("candlemaker lookalikes and questions do not read as gigs", () => {
  expect(isGigCommand("Do you need two candlemakers?")).toBe(false);
  expect(isGigCommand("need 2 candlemakerx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("need 2 candlemakerx in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a candlemakerx offering handmade candles")).toBeUndefined();
  expect(parseGigPosting("post a gig: need a candlemaker in Brooklyn, $50/hr").slots).toBeUndefined();
});
