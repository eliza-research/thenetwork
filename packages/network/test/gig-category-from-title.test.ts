import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("the gig category follows the titled role, not a plus skill mentioned later", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr, photography experience a plus")).toMatchObject({ title: "bartender", category: "event_staff" });
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr, photography experience a plus")).toMatchObject({ title: "tutor", category: "tutoring" });
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr, photography experience a plus")).toMatchObject({ title: "cleaner", category: "labor_moving" });
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, bartending experience a plus").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a mural painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").category).toBe("labor_moving");
});
