import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kitchen porter gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a kitchen porter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 kitchen porters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("kitchen porter lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a kitchen porterx in Brooklyn, $50/hr").category).toBeUndefined();
});
