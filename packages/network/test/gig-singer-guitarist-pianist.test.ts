import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("singer, guitarist and pianist start gig intake like a dj", () => {
  expect(isGigCommand("need a singer")).toBe(true);
  expect(isGigCommand("need a guitarist")).toBe(true);
  expect(isGigCommand("need a pianist")).toBe(true);
  expect(isGigCommand("need a dj")).toBe(true);
  expect(isGigCommand("need a singer?")).toBe(false);
});

test("counted music roles supply the worker count and creative category", () => {
  expect(isGigCommand("need 2 singers")).toBe(true);
  expect(isGigCommand("need 2 guitarists")).toBe(true);
  expect(isGigCommand("need 2 pianists")).toBe(true);
  expect(isGigCommand("need 2 musicians")).toBe(true);
  expect(parseGigPosting("post a gig: need a singer in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need a guitarist in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need a pianist in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need 2 singers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two singers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 guitarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 pianists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 musicians in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 djs in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
});
