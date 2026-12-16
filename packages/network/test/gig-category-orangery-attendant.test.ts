import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an orangery attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an orangery attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 orangery attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("orangery attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an orangery attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
