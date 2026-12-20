import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a warehouse worker gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a warehouse worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 warehouse workers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two warehouse workers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two warehouse workers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for warehouse workers", () => {
  expect(parseGigPosting("not two warehouse workers, need three movers")).toMatchObject({ slots: 3, category: "labor_moving" });
  expect(parseGigPosting("need a mover to help three warehouse workers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two warehouse workers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
