import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coat check attendant gig reads as event_staff, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a coat check attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 coat check attendants in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(isGigCommand("need two coat check attendants in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two coat check attendants in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("the requested count belongs to the worker role for coat check attendants", () => {
  expect(parseGigPosting("not two coat check attendants, need three ushers")).toMatchObject({ slots: 3, category: "event_staff" });
  expect(parseGigPosting("need an usher to help three coat check attendants").slots).toBeUndefined();
  expect(isGigCommand("Do you need two coat check attendants?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
