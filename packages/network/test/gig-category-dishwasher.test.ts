import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dishwasher gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a dishwasher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 dishwashers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two dishwashers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two dishwashers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for dishwashers", () => {
  expect(parseGigPosting("not two dishwashers, need three bartenders")).toMatchObject({ slots: 3, category: "event_staff" });
  expect(parseGigPosting("need a bartender to help three dishwashers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two dishwashers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
