import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an auctioneer gig reads as event_staff like a bartender gig", () => {
  expect(isGigCommand("need an auctioneer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need an auctioneer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a stated count of auctioneers reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 auctioneers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 auctioneers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "event_staff",
  });
  expect(parseGigPosting("post a gig: need two auctioneers in Brooklyn, $50/hr").slots).toBe(2);
});

test("an auction lookalike or a question is not an auctioneer gig", () => {
  expect(isGigCommand("need an auction in Brooklyn")).toBe(false);
  expect(isGigCommand("Do you need an auctioneer?")).toBe(false);
  expect(parseGigPosting("post a gig: need an auctioneerx in Brooklyn, $50/hr").category).toBeUndefined();
});
