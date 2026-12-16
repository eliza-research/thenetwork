import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a whitewasher gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a whitewasher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 whitewashers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("whitewasher counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a whitewasher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 whitewashers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two whitewashers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 whitewashers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two whitewashers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two whitewashers?")).toBe(false);
});

test("a whitewasher offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a whitewasher offering whitewashing")?.side).toBe("offering");
  expect(classify("I'm a whitewasher offering whitewashing").desireId).toBe("offer_local_service");
});
