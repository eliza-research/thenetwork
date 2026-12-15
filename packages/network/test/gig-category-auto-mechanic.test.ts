import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an auto gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an auto mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need auto repair in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need car detailing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a car wash in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated mechanic count reads as slots like a plumber count", () => {
  expect(parseGigPosting("post a gig: need 2 mechanics in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(parseGigPosting("post a gig: need two mechanics in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 auto mechanics in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 car detailers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(isGigCommand("need 2 mechanics in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two mechanics?")).toBe(false);
});

test("a mechanic offering auto repair carries the labor_moving category", () => {
  expect(parseNaturalGigIntent("I'm a mechanic offering auto repair")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
});
