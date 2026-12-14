import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a meat cutter gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a meat cutter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 meat cutters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("meat cutter lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a meat cutterx in Brooklyn, $50/hr").category).toBeUndefined();
});
