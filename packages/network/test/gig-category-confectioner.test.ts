import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a confectioner gig reads as event_staff like a caterer or bartender gig", () => {
  expect(parseGigPosting("post a gig: need a confectioner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 confectioners in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a confectionery or a confectioner lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a confectionery in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a confectionerx in Brooklyn, $50/hr").category).toBeUndefined();
});
