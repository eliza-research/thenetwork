import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a caulker gig reads as labor_moving like other trade gigs", () => {
  expect(parseGigPosting("post a gig: need a caulker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 caulkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a glazier in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted caulker slots read from digit and spelled counts", () => {
  expect(parseGigPosting("post a gig: need 2 caulkers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two caulkers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two caulkers in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a refused or audience caulker count does not set slots or category", () => {
  const refused = parseGigPosting("post a gig: need a photographer in Brooklyn, not 2 caulkers, $50/hr");
  expect(refused.category).toBe("photography");
  expect(refused.slots).toBeUndefined();
  const audience = parseGigPosting("post a gig: need a photographer for 20 caulkers in Brooklyn, $50/hr");
  expect(audience.category).toBe("photography");
  expect(audience.slots).toBeUndefined();
});

test("neighboring categories and lookalikes are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need caulk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a caulkerx in Brooklyn, $50/hr").category).toBeUndefined();
});
