import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sushi chef gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a sushi chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sushi chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("sushi chef lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a sushi chefx in Brooklyn, $50/hr").category).toBeUndefined();
});
