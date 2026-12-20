import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lifeguard gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a lifeguard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 lifeguards in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two lifeguards in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two lifeguards in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for lifeguards", () => {
  expect(parseGigPosting("not two lifeguards, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three lifeguards").slots).toBeUndefined();
  expect(isGigCommand("Do you need two lifeguards?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
