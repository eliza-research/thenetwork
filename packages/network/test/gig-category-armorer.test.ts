import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an armorer gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need an armorer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an armourer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 armorers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two armorers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an armorer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three armorers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no armorers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an armorerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two armorers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an armorer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("armoring/armouring activity forms are labor_moving (review)", () => {
  expect(parseGigPosting("post a gig: need armoring work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need armouring work in Brooklyn, $50/hr").category).toBe("labor_moving");
});
