import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a concession worker gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a concession worker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 concession workers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("concession worker lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a concession workerx in Brooklyn, $50/hr").category).toBeUndefined();
});
