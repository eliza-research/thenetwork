import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shoeshiner gig reads as labor_moving like a cleaner gig", () => {
  expect(parseGigPosting("post a gig: need a shoeshiner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shoeshiners in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a shoe shiner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a shoe-shiner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 shoe shiners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two shoe shiners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need shoeshining in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shoe shining in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shoe-shining in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shoe shiner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three shoe shiners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no shoe shiners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shoeshining needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shoe shining needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not shoe shining")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not shoe-shining").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a shoeshinerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need shoeshiningx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shoe in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shiner in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a shoe shiner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a shoeshiner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two shoe shiners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shoe shiner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
