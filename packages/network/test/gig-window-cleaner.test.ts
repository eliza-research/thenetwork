import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a window cleaner/washer gig reads like other counted gig roles", () => {
  expect(isGigCommand("need a window cleaner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a window washer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 window cleaners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 window cleaners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two window washers in Brooklyn, $50/hr").slots).toBe(2);
  expect(gigSlotAnswer("2 window cleaners")).toBe(2);
});

test("offering window washing reads as a gig offering", () => {
  expect(parseNaturalGigIntent("offering window washing in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("selling window cleaning services")?.side).toBe("offering");
});

test("window controls stay unrouted", () => {
  expect(isGigCommand("Do you need two window cleaners?")).toBe(false);
  expect(isGigCommand("need a window in Brooklyn")).toBe(false);
  expect(gigSlotAnswer("2 windows")).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 cleaners, not window cleaners").slots).toBe(2);
});
