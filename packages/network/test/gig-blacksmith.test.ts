import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a blacksmith gig reads like a carpenter gig", () => {
  expect(isGigCommand("need a blacksmith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 blacksmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two blacksmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two blacksmiths?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 blacksmiths in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(parseGigPosting("post a gig: need two blacksmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a blacksmith in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("need a blacksmith in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a blacksmith offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a blacksmith offering metalwork in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "labor_moving", rateUnit: "hourly", rateMinCents: 5000,
  });
});
