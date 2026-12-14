import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a mixologist gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a mixologist in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 mixologists in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("mixology alone does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a mixology class in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mixologistx in Brooklyn, $50/hr").category).toBeUndefined();
});
