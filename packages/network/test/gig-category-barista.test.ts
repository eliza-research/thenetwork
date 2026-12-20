import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a barista gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a barista in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 baristas in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two baristas in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two baristas in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for baristas", () => {
  expect(parseGigPosting("not two baristas, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three baristas").slots).toBeUndefined();
  expect(isGigCommand("Do you need two baristas?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
