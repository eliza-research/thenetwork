import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stonemason gig reads as labor_moving, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a stonemason in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 stonemasons in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two stonemasons in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two stonemasons in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("the requested count belongs to the worker role for stonemasons", () => {
  expect(parseGigPosting("not two stonemasons, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three stonemasons").slots).toBeUndefined();
  expect(isGigCommand("Do you need two stonemasons?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
