import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pest control technician gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a pest control technician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pest control technicians in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two pest control technicians in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two pest control technicians in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for pest control technicians", () => {
  expect(parseGigPosting("not two pest control technicians, need three exterminators")).toMatchObject({ slots: 3, category: "labor_moving" });
  expect(parseGigPosting("need an exterminator to help three pest control technicians").slots).toBeUndefined();
  expect(isGigCommand("Do you need two pest control technicians?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
