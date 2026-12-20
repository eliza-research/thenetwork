import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a millwright gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a millwright in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 millwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two millwrights in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two millwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for millwrights", () => {
  expect(parseGigPosting("not two millwrights, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three millwrights").slots).toBeUndefined();
  expect(isGigCommand("Do you need two millwrights?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
