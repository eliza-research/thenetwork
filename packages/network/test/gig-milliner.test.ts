import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a milliner gig reads like a tailor/stylist gig", () => {
  expect(isGigCommand("need a milliner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 milliners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two milliners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two milliners?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 milliners in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two milliners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseNaturalGigIntent("I'm a milliner offering custom hats")).toMatchObject({
    side: "offering", category: "creative",
  });
});
