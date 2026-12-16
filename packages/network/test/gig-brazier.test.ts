import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a brazier gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a brazier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 braziers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("brazier counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a brazier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 braziers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two braziers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 braziers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two braziers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two braziers?")).toBe(false);
});

test("a brazier offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a brazier offering brass work")?.side).toBe("offering");
  expect(classify("I'm a brazier offering brass work").desireId).toBe("offer_local_service");
});
