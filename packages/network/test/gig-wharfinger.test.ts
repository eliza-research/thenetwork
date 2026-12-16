import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a wharfinger gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a wharfinger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wharfingers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("wharfinger counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a wharfinger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 wharfingers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two wharfingers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 wharfingers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two wharfingers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two wharfingers?")).toBe(false);
});

test("a wharfinger offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a wharfinger offering wharf management")?.side).toBe("offering");
  expect(classify("I'm a wharfinger offering wharf management").desireId).toBe("offer_local_service");
});
