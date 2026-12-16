import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a girdler gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a girdler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 girdlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("girdler counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a girdler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 girdlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two girdlers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 girdlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two girdlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two girdlers?")).toBe(false);
});

test("a girdler offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a girdler offering belt making")?.side).toBe("offering");
  expect(classify("I'm a girdler offering belt making").desireId).toBe("offer_local_service");
});
