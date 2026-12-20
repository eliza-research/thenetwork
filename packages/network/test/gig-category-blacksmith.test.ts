import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a blacksmith gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a blacksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 blacksmiths in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two blacksmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two blacksmiths in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for blacksmiths", () => {
  expect(parseGigPosting("not two blacksmiths, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three blacksmiths").slots).toBeUndefined();
  expect(isGigCommand("Do you need two blacksmiths?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
