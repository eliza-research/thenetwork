import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wedding planner gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a wedding planner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 wedding planners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two wedding planners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two wedding planners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for wedding planners", () => {
  expect(parseGigPosting("not two wedding planners, need three ushers")).toMatchObject({ slots: 3, category: "event_staff" });
  expect(parseGigPosting("need an usher to help three wedding planners").slots).toBeUndefined();
  expect(isGigCommand("Do you need two wedding planners?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
