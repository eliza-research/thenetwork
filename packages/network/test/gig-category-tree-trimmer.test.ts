import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tree trimmer gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a tree trimmer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tree trimmers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two tree trimmers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two tree trimmers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for tree trimmers", () => {
  expect(parseGigPosting("not two tree trimmers, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three tree trimmers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two tree trimmers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
