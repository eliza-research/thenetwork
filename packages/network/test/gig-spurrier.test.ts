import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a spurrier gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a spurrier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 spurriers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("spurrier counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a spurrier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 spurriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two spurriers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 spurriers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two spurriers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two spurriers?")).toBe(false);
});

test("a spurrier offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a spurrier offering spur making")?.side).toBe("offering");
  expect(classify("I'm a spurrier offering spur making").desireId).toBe("offer_local_service");
});
