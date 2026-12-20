import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pastry chef gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a pastry chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pastry chefs in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two pastry chefs in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two pastry chefs in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for pastry chefs", () => {
  expect(parseGigPosting("not two pastry chefs, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three pastry chefs").slots).toBeUndefined();
  expect(isGigCommand("Do you need two pastry chefs?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
