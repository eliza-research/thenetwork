import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a pastry chef gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a pastry chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pastry chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("chef lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a pastry chefx in Brooklyn, $50/hr").category).toBeUndefined();
});
