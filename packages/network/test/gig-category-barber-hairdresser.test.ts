import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a barber or hairdresser gig reads as creative like a stylist gig", () => {
  expect(parseGigPosting("post a gig: need a barber in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 barbers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hairdresser in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hairdressers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
