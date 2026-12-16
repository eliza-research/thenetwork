import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a flaxdresser gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a flaxdresser in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 flaxdressers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("flaxdresser counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a flaxdresser in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 flaxdressers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two flaxdressers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 flaxdressers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two flaxdressers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two flaxdressers?")).toBe(false);
});

test("a flaxdresser offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a flaxdresser offering flax dressing")?.side).toBe("offering");
  expect(classify("I'm a flaxdresser offering flax dressing").desireId).toBe("offer_local_service");
});
