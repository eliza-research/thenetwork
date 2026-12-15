import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a locker room attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a locker room attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 locker room attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("locker room attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a locker room attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
