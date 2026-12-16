import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a reaper gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a reaper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need reaping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated reaper count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need a reaper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 reapers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two reapers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 reapers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two reapers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two reapers?")).toBe(false);
});

test("a reaper offering work reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a reaper offering harvest help in Brooklyn")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
});
