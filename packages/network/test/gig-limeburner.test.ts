import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a limeburner gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a limeburner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 limeburners in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("limeburner counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a limeburner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 limeburners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two limeburners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 limeburners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two limeburners in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two limeburners?")).toBe(false);
});

test("a limeburner offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a limeburner offering lime burning")?.side).toBe("offering");
  expect(classify("I'm a limeburner offering lime burning").desireId).toBe("offer_local_service");
});
