import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a fellmonger gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a fellmonger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 fellmongers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("fellmonger counts read as slots and start a gig like painter counts", () => {
  expect(isGigCommand("need a fellmonger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 fellmongers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fellmongers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 fellmongers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two fellmongers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two fellmongers?")).toBe(false);
});

test("a fellmonger offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a fellmonger offering hide dressing")?.side).toBe("offering");
  expect(classify("I'm a fellmonger offering hide dressing").desireId).toBe("offer_local_service");
});
