import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a cooper gig reads as labor_moving like a painter or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a cooper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coopers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated cooper count reaches gig intake, digit or spelled", () => {
  expect(isGigCommand("need a cooper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 coopers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two coopers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two coopers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two coopers?")).toBe(false);
});

test("a cooper offering services reads as a natural gig offer, scam cues still blocked", () => {
  expect(parseNaturalGigIntent("I'm a cooper offering barrel repair")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
  expect(parseNaturalGigIntent("I'm a cooper offering barrel repair, wire transfer only")).toBeUndefined();
});
