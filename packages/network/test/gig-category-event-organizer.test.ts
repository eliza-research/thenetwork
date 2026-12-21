import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a event organizer gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a event organizer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 event organizers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two event organizers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two event organizers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for event organizers", () => {
  expect(parseGigPosting("not two event organizers, need three bartenders")).toMatchObject({ slots: 3, category: "event_staff" });
  expect(parseGigPosting("need a bartender to help three event organizers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two event organizers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
