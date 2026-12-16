import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a furbisher gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a furbisher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 furbishers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("furbisher counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a furbisher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 furbishers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two furbishers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 furbishers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two furbishers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two furbishers?")).toBe(false);
});

test("a furbisher offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a furbisher offering armour polishing")?.side).toBe("offering");
  expect(classify("I'm a furbisher offering armour polishing").desireId).toBe("offer_local_service");
});
