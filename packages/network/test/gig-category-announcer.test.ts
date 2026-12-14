import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an announcer gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an announcer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 announcers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("announcer lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an announcerx in Brooklyn, $50/hr").category).toBeUndefined();
});
