import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a laundry attendant gig reads as labor_moving like a housekeeper gig", () => {
  expect(parseGigPosting("post a gig: need a laundry attendant in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 laundry attendants in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two laundry attendants in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a launderer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need laundry in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ironing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a housekeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a laundry attendant")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three laundry attendants").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no laundry attendants needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a laundererx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ironingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two laundry attendants in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a laundry attendant?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
