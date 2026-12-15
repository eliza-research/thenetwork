import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an apothecary gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need an apothecary in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 apothecaries in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("an apothecary lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an apothecaryx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 apothecarys in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an apothecar in Brooklyn, $50/hr").category).toBeUndefined();
});
