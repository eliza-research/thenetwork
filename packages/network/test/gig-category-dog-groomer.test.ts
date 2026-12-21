import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dog groomer gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a dog groomer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dog groomers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two dog groomers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two dog groomers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for dog groomers", () => {
  expect(parseGigPosting("not two dog groomers, need three cleaners")).toMatchObject({ slots: 3, category: "labor_moving" });
  expect(parseGigPosting("need a cleaner to help three dog groomers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two dog groomers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
