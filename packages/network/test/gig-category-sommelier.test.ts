import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sommelier gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sommeliers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("lookalikes and a bare wine mention stay unread", () => {
  expect(parseGigPosting("post a gig: need a sommelierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wine in Brooklyn, $50/hr").category).toBeUndefined();
});
