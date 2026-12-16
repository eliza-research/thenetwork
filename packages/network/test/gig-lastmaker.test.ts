import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a lastmaker gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a lastmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lastmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated lastmaker count reaches the gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 lastmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two lastmakers in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a lastmaker starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a lastmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lastmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a lastmaker?")).toBe(false);
  expect(isGigCommand("Do you need two lastmakers?")).toBe(false);
});

test("a lastmaker offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a lastmaker offering shoe lasts")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a lastmaker offering shoe lasts").desireId).toBe("offer_local_service");
});
