import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an expediter gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an expediter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 expediters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("expediter lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an expediterx in Brooklyn, $50/hr").category).toBeUndefined();
});
