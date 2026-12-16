import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a combmaker gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a combmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 combmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated combmaker count reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 combmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two combmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a combmaker in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("combmaker requests reach gig intake, questions do not", () => {
  expect(isGigCommand("need a combmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 combmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two combmakers?")).toBe(false);
});

test("a combmaker offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a combmaker selling handmade combs")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a combmaker selling handmade combs").desireId).toBe("offer_local_service");
});
