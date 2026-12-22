import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a window washer gig reads as labor_moving like a cleaner gig", () => {
  expect(parseGigPosting("post a gig: need a windowwasher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need windowwashers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a window washer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a window-washer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 window washers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two window washers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need windowwashing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need window washing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need window-washing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a window washer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three window washers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no window washers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no windowwashing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no window washing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not window washing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not window-washing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a windowwasherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need window washingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a window in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a washer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a window washer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a windowwasher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two window washers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a window washer?")).toBe(false);
});

test("review regression cases", () => {
  expect(parseGigPosting("post a gig: need a window washing instructor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a window washing tutor for my crew, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a window-washing trainer in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a window washer instructor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need window washing in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
