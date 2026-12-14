import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a roofer, welder or mechanic gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 roofers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 welders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 mechanics in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("lookalikes and other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need roofing supplies in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need welding supplies in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mechanical help in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mechanics tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a quantum mechanics tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
