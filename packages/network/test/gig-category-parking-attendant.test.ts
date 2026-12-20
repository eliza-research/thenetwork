import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a parking attendant gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a parking attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 parking attendants in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two parking attendants in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two parking attendants in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for parking attendants", () => {
  expect(parseGigPosting("not two parking attendants, need three ushers")).toMatchObject({ slots: 3, category: "event_staff" });
  expect(parseGigPosting("need an usher to help three parking attendants").slots).toBeUndefined();
  expect(isGigCommand("Do you need two parking attendants?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
