import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a pattenmaker gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a pattenmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pattenmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated pattenmaker count reads as slots and starts a gig", () => {
  expect(parseGigPosting("post a gig: need 2 pattenmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two pattenmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a pattenmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 pattenmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two pattenmakers?")).toBe(false);
});

test("a pattenmaker offering services routes like a painter offering services", () => {
  const phrase = "I'm a pattenmaker offering local services";
  expect(classify(phrase).desireId).toBe("offer_local_service");
  expect(parseNaturalGigIntent(phrase)).toMatchObject({ side: "offering", category: "labor_moving" });
});
