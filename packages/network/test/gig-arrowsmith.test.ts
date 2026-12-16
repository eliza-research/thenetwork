import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("an arrowsmith gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need an arrowsmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 arrowsmiths in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("arrowsmith counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need an arrowsmith in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 arrowsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two arrowsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 arrowsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two arrowsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two arrowsmiths?")).toBe(false);
});

test("an arrowsmith offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm an arrowsmith offering arrow making")?.side).toBe("offering");
  expect(classify("I'm an arrowsmith offering arrow making").desireId).toBe("offer_local_service");
});
