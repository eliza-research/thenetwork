import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a prep cook gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a prep cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 prep cooks in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two prep cooks in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two prep cooks in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for prep cooks", () => {
  expect(parseGigPosting("not two prep cooks, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three prep cooks").slots).toBeUndefined();
  expect(isGigCommand("Do you need two prep cooks?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
