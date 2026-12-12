import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("cleaner and trade gigs read as labor_moving like handyman", () => {
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need house cleaning in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a plumber in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an electrician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 cleaners in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("existing categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
