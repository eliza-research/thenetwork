import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stated count of potters reads as gig slots, digit or spelled", () => {
  expect(isGigCommand("need 2 potters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two potters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 potters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two potters in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two potters?")).toBe(false);
});

test("a potter offering services reads as a natural gig offer, like other trade roles", () => {
  expect(parseNaturalGigIntent("I'm a potter offering ceramics classes")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("I am a potter available for local workshops")).toMatchObject({ side: "offering" });
});

test("a potter price is not a headcount", () => {
  expect(parseGigPosting("post a gig: $75 potter in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: 2.5 potters in Brooklyn").slots).toBeUndefined();
});
