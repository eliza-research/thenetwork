import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wheelwright gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a wheelwright in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wheelwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two wheelwrights in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two wheelwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for wheelwrights", () => {
  expect(parseGigPosting("not two wheelwrights, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three wheelwrights").slots).toBeUndefined();
  expect(isGigCommand("Do you need two wheelwrights?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
